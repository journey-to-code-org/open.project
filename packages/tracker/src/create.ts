// Creation: a ticket on a route becomes a GitHub draft, issue or discussion, as the linked person (ADR 0012, D-b).
// Every refusal is a fixed comment on the ticket (D-c). Nothing here logs titles, names or bodies.
import {
  GitHubRequestError,
  type ActingGateways,
  type Category,
  type RepoInfo,
  type StatusOption,
} from "@open-project/core";
import type { TrackerProvider } from "@open-project/store";
import { gateFor, isNoAccess, isReauthError } from "./access";
import { LINK_CODE_TTL_MS, linkCommentText, noLinkingCommentText, oauthLinkCommentText, trackerLinkId } from "./link";
import { matchRoute, routeKeyOf } from "./routes";
import { requeuePending } from "./requeue";
import { optionForCategory } from "./status";
import {
  TrackerError,
  type ExternalTicket,
  type InboundEvent,
  type StatusCategory,
  type TrackerAdapter,
  type TrackerDeps,
  type TrackerLink,
  type TrackerRoute,
} from "./types";

const TITLE_MAX = 256;
const BODY_MAX = 65_000;
/**
 * A reservation with no GitHub ids this old is stale, so it is replaced (R3-reserve). Five minutes, so the outbox's retries
 * reach this window before the last attempt (R4-young). The one residual risk, decision D61 in ADR 0012: a crash after the
 * GitHub write and before the targets are stored leaves a reservation with no ids, and once it is stale a second item can be
 * created. Nothing here hides that.
 */
export const RESERVATION_STALE_MS = 5 * 60_000;
/** What a young reservation's retry is told (R4-young). Fixed text, with no ticket content. */
const IN_PROGRESS = "creation of this ticket is in progress; it will be retried";
/**
 * The waits between the attempts to store a created item's GitHub ids (R5-targets): three attempts in all. A failure after the
 * last one is logged, and the creation carries on, since the item exists.
 */
const TARGET_BACKOFF_MS = [200, 400];
/** The name a bridge creator's link code shows. The creator's own name is never stored (D-privacy-bridge). */
const ANONYMOUS_CREATOR = "a tracker user";

const REFUSED_ACCESS = "Not created on GitHub: the linked GitHub account cannot create work in that place.";
const REFUSED_PUBLIC = "Not created on GitHub: the target is public, and this route does not allow public targets.";
const REFUSED_AUTOMATION = "Not created on GitHub: that repository does not accept work from trackers.";
const REFUSED_ISSUES = "Not created on GitHub: issues are turned off for that repository.";
const REFUSED_DISCUSSIONS = "Not created on GitHub: discussions are turned off for that repository.";
const REFUSED_CATEGORY = "Not created on GitHub: that discussion category does not exist.";
const REAUTH = "Your GitHub sign-in has expired. Sign in to open.project with GitHub, then create the ticket again.";

/**
 * What a creation attempt came to, for logs only. "created": the item and its link are stored. "refused": a fixed
 * comment says why nothing was created. "pending": the creator has no link yet and was sent a link code. "ignored":
 * nothing applies to this event.
 */
export type CreateOutcome = "created" | "refused" | "pending" | "ignored";

/** A refusal stops the creation; its message is posted on the ticket. */
class Refusal extends Error {}

function refuse(text: string): never {
  throw new Refusal(text);
}

/** Where the item goes, once the route and the GitHub facts agree. */
type Target =
  | { kind: "issue"; owner: string; repository: string; repo: RepoInfo; projectId: string | null }
  | { kind: "discussion"; owner: string; repository: string; repo: RepoInfo; categoryId: string }
  | { kind: "draft"; owner: string; number: number; projectId: string };

/** What was created on GitHub, in the shape the link row and the notify step need. */
interface Created {
  githubKind: TrackerLink["githubKind"];
  owner: string;
  repository: string | null;
  contentNodeId: string | null;
  itemNodeId: string | null;
  projectNodeId: string | null;
  /** Null for a draft: a draft has no URL of its own, so only the comment is sent. */
  remote: { url: string; title: string } | null;
  text: string;
}

/**
 * Creates the GitHub item for one created ticket (D-b). `given` is the ticket as the bridge's webhook carried it. Jira and
 * Linear leave it out, and the ticket is read back. A bridge ticket is never read back (B-a), so without `given` nothing
 * is written.
 *
 * The link is reserved before the GitHub write and completed after it (R3-reserve, D61). A reservation has no GitHub ids
 * until the write has happened. A reservation a second job finds while it is young makes that job throw, so the outbox
 * retries it (R4-young), because the first attempt may still finish. An old one is stale, so it is replaced. A refusal, a 401 or a
 * 4xx that GitHub answered before creating anything releases the reservation. Any other failed write keeps it (R5-outcome).
 */
export async function handleCreated(
  deps: TrackerDeps,
  adapter: TrackerAdapter,
  event: InboundEvent,
  given?: ExternalTicket,
): Promise<CreateOutcome> {
  const provider = adapter.provider;
  const actorId = event.actorId;
  if (actorId === null) return skipped(deps, provider, "no actor", "ignored");
  const existing = await deps.store.getTrackerLinkForExternal(provider, event.externalId);
  if (existing) {
    // A link with a GitHub id is done (B-b). One without is a reservation: another attempt is writing it, or it stopped.
    if (existing.contentNodeId !== null || existing.itemNodeId !== null) {
      return skipped(deps, provider, "already linked", "ignored");
    }
    if (clock(deps) - existing.createdAt < RESERVATION_STALE_MS) {
      warn(deps, provider, "reservation in progress");
      throw new TrackerError(IN_PROGRESS);
    }
    // Stale: replaced only while it is still this same reservation (R5-outcome). A false return means another attempt replaced
    // or filled it first, so this attempt waits for the outbox to retry.
    if (!(await releaseReservation(deps, existing))) {
      warn(deps, provider, "reservation replaced by another attempt");
      throw new TrackerError(IN_PROGRESS);
    }
  }
  const ticket = given ?? (adapter.canRead ? await adapter.getTicket(event.externalId) : null);
  if (!ticket) return skipped(deps, provider, "ticket not found", "ignored");
  // A created event is for the creator; anything else is not ours to act on.
  if (ticket.creatorId !== actorId) return skipped(deps, provider, "not the creator", "ignored");
  const route = matchRoute(deps.routes, provider, ticket);
  if (!route) return skipped(deps, provider, "no route", "ignored");

  const account = await deps.store.getTrackerAccount(provider, actorId);
  if (!account) return unlinkedCreator(deps, adapter, event, actorId);

  const gateways = await actingFor(deps, account.githubId);
  if (!gateways) {
    await adapter.comment(event.externalId, REAUTH);
    return skipped(deps, provider, "sign-in expired", "refused");
  }

  // The pre-write checks run first, as they always have. A failed check posts its refusal and returns before any reservation.
  let target: Target;
  try {
    if (gateFor(deps.repoGates, route.repository)?.denyAutomation) refuse(REFUSED_AUTOMATION);
    target = await resolveTarget(gateways, route);
  } catch (err) {
    // A 401 from one of the creator's reads: their sign-in no longer works. The same comment as an expired sign-in, and no retry (R5-reauth).
    if (isReauthError(err)) {
      await adapter.comment(event.externalId, REAUTH);
      return skipped(deps, provider, "sign-in expired", "refused");
    }
    if (!(err instanceof Refusal)) throw err;
    await adapter.comment(event.externalId, err.message);
    return skipped(deps, provider, "refused", "refused");
  }

  // Reserved before the GitHub write, so a second send of the same ticket finds the reservation and creates nothing (B-b).
  // A lost race: another job reserved it first, and the first reservation wins (D-h).
  const reservation: TrackerLink = {
    id: trackerLinkId(provider, event.externalId),
    provider,
    externalId: event.externalId,
    externalKey: ticket.key,
    // A bridge ticket is never stored, so its link keeps no URL (D-privacy-bridge, C-bridge-store).
    externalUrl: adapter.canRead ? ticket.url : "",
    githubKind: target.kind,
    owner: target.owner,
    repository: target.kind === "draft" ? null : target.repository,
    // No GitHub ids until the write has happened (R3-reserve).
    contentNodeId: null,
    itemNodeId: null,
    projectNodeId: null,
    syncStatus: route.syncStatus,
    createdBy: account.githubId,
    createdAt: clock(deps),
    // The route's settings at creation: status writes and sends are checked against them later (D-allow, D-route).
    allowPublic: route.allowPublic,
    routeKey: routeKeyOf(route),
  };
  if (!(await deps.store.createTrackerLink(reservation))) return skipped(deps, provider, "link already stored", "ignored");

  let created: Created;
  try {
    // The GitHub write is refused the way the reads are (C-refuse): a 403 or 404 becomes the access comment.
    created = await accessOrRefuse(() => createItem(gateways, target, ticket));
  } catch (err) {
    // The reservation is released only when GitHub clearly created nothing (R5-outcome): a refusal, a 401, or another 4xx
    // (GitHub answered before creating). Any other failure may have reached GitHub, so the reservation is kept. The retry then
    // waits out the in-progress window, and a duplicate is possible only when GitHub did create the item (D61).
    if (isReauthError(err)) {
      await releaseReservation(deps, reservation);
      await adapter.comment(event.externalId, REAUTH);
      return skipped(deps, provider, "sign-in expired", "refused");
    }
    if (err instanceof Refusal) {
      await releaseReservation(deps, reservation);
      await adapter.comment(event.externalId, err.message);
      return skipped(deps, provider, "refused", "refused");
    }
    if (isRejectedWrite(err)) {
      await releaseReservation(deps, reservation);
      throw err;
    }
    warn(deps, provider, "create: reservation kept", statusOf(err));
    throw err;
  }

  // From here nothing may throw: the item exists, so the job must complete, and no retry may create a second one (D61).
  // Step 1 stores the content and project ids before the board is read (R5-targets), so a status event meanwhile waits.
  await storeTargets(deps, provider, reservation.id, { contentNodeId: created.contentNodeId, itemNodeId: null, projectNodeId: created.projectNodeId });
  // The board read is best effort (F8-edge): a failed read leaves the item id null.
  if (created.githubKind === "issue" && created.contentNodeId !== null && created.projectNodeId !== null) {
    created.itemNodeId = await boardItemOf(deps, provider, gateways, created.contentNodeId, created.projectNodeId);
  }
  deps.log?.info?.({ provider, kind: created.githubKind }, "tracker item created");
  // The board status is written before the item id is stored, so it uses the category read at the start of this job (R5-applied).
  // A status change that arrives meanwhile is retried until the item id exists (R5-status).
  if (created.projectNodeId !== null) {
    await applyBoardStatus(deps, provider, gateways, route, ticket.category, created.projectNodeId, created.itemNodeId);
  }
  // Step 3: the item id is what lets the status events apply, so it is stored last (R5-targets).
  await storeTargets(deps, provider, reservation.id, {
    contentNodeId: created.contentNodeId,
    itemNodeId: created.itemNodeId,
    projectNodeId: created.projectNodeId,
  });
  // Accepted residual (R5-targets): a crash between the item-id write and this notify loses the remote link and the created comment.
  // The item itself and its link are kept, so nothing is created twice.
  await notify(deps, adapter, event.externalId, created);
  return "created";
}

/** Releases a reservation made at its own createdAt (R5-outcome). False when another attempt has replaced or filled it. */
function releaseReservation(deps: TrackerDeps, reservation: TrackerLink): Promise<boolean> {
  return deps.store.releaseTrackerReservation(reservation.id, reservation.createdAt);
}

/**
 * A GitHub 4xx that is neither 401, 403 nor 404: GitHub refused the request before it created anything, so the reservation can
 * be released and the job retried (R5-outcome). The 401, 403 and 404 cases are handled by their own branches.
 */
function isRejectedWrite(err: unknown): boolean {
  return err instanceof GitHubRequestError && err.status >= 400 && err.status < 500 && ![401, 403, 404].includes(err.status);
}

/**
 * Stores the GitHub ids of a created item (R5-targets). Three attempts in all, 200 ms and then 400 ms apart. The write is needed
 * for a status event to apply, so a failure is logged by its error name, and the creation carries on: nothing here may throw.
 */
async function storeTargets(
  deps: TrackerDeps,
  provider: TrackerProvider,
  id: string,
  targets: { contentNodeId: string | null; itemNodeId: string | null; projectNodeId: string | null },
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await deps.store.setTrackerLinkTargets(id, targets);
      return;
    } catch (err) {
      const delay = TARGET_BACKOFF_MS[attempt];
      if (delay === undefined) {
        deps.log?.error({ provider, reason: "link targets: not stored", error: err instanceof Error ? err.name : "Error" }, "tracker create");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * The creator has no tracker link yet (C-link). "oauth": the ticket waits as a pending row, and the creator is sent the
 * sign-in link, which holds no secret. "code" (the bridge): the creator is sent a one-time code and no pending row is
 * written, since the bridge's ticket is never kept; the creator is asked to send it again. That code's comment is visible
 * to every reader of the ticket, a documented limitation of a tool with no identity provider (ADR 0012, D52). Absent:
 * nothing is stored, and the creator is told that linking is not set up on this server.
 */
async function unlinkedCreator(deps: TrackerDeps, adapter: TrackerAdapter, event: InboundEvent, actorId: string): Promise<CreateOutcome> {
  const provider = adapter.provider;
  const linking = deps.linking[provider];
  if (linking === "oauth") {
    await deps.store.addTrackerPending({ provider, externalId: event.externalId, accountId: actorId, now: clock(deps) });
    // A bind that committed after the account read in handleCreated, and before the pending row above, queued nothing for this
    // ticket. Reading the account again catches it, so the ticket is queued now and not stranded (R5-requeue).
    const account = await deps.store.getTrackerAccount(provider, actorId);
    if (account) {
      await requeuePending(deps, provider, actorId, account.linkedAt);
      return skipped(deps, provider, "creator linked meanwhile", "pending");
    }
    await adapter.comment(event.externalId, oauthLinkCommentText(provider, deps.publicUrl));
    return skipped(deps, provider, "creator not linked", "pending");
  }
  if (linking === "code") {
    const code = await deps.store.createTrackerLinkCode(
      { provider, externalAccountId: actorId, displayName: ANONYMOUS_CREATOR },
      LINK_CODE_TTL_MS,
    );
    await adapter.comment(event.externalId, linkCommentText(provider, deps.publicUrl, code, false));
    return skipped(deps, provider, "creator not linked", "pending");
  }
  await adapter.comment(event.externalId, noLinkingCommentText(provider));
  return skipped(deps, provider, "linking not set up", "refused");
}

/** Resolves the route's target on GitHub as the creator. Each failed check is a Refusal with its fixed text. */
async function resolveTarget(gateways: ActingGateways, route: TrackerRoute): Promise<Target> {
  if (route.kind === "draft") {
    // parseTrackerRoutes requires githubProject for a draft.
    const board = route.githubProject;
    if (!board) refuse(REFUSED_ACCESS);
    const projectId = await boardOrRefuse(gateways, board.owner, board.number, route.allowPublic);
    return { kind: "draft", owner: board.owner, number: board.number, projectId };
  }

  // parseTrackerRoutes requires a repository for an issue or a discussion.
  const repository = route.repository;
  if (repository === null) refuse(REFUSED_ACCESS);
  const [owner = "", name = ""] = repository.split("/");
  const repo = await accessOrRefuse(() => gateways.repos.getRepo(owner, name));
  if (repo.visibility === "PUBLIC" && !route.allowPublic) refuse(REFUSED_PUBLIC);

  if (route.kind === "issue") {
    if (!repo.hasIssuesEnabled) refuse(REFUSED_ISSUES);
    const projectId = route.githubProject
      ? await boardOrRefuse(gateways, route.githubProject.owner, route.githubProject.number, route.allowPublic)
      : null;
    return { kind: "issue", owner, repository, repo, projectId };
  }

  const enabled = await accessOrRefuse(() => gateways.discussions.enabled(owner, name));
  if (!enabled) refuse(REFUSED_DISCUSSIONS);
  const categories: Category[] = await accessOrRefuse(() => gateways.discussions.categories(owner, name));
  const category = categories.find((c) => c.name === route.discussionCategory);
  if (!category) refuse(REFUSED_CATEGORY);
  return { kind: "discussion", owner, repository, repo, categoryId: category.id };
}

async function boardOrRefuse(
  gateways: ActingGateways,
  owner: string,
  number: number,
  allowPublic: boolean,
): Promise<string> {
  const projectId = await accessOrRefuse(() => gateways.projects.findProjectId(owner, number));
  const publicBoard = await accessOrRefuse(() => gateways.projects.isPublic(projectId));
  if (publicBoard && !allowPublic) refuse(REFUSED_PUBLIC);
  return projectId;
}

/** Maps a read the creator cannot make onto the access refusal; other errors propagate. */
async function accessOrRefuse<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (isNoAccess(err)) refuse(REFUSED_ACCESS);
    throw err;
  }
}

async function createItem(gateways: ActingGateways, target: Target, ticket: ExternalTicket): Promise<Created> {
  const title = cleanTitle(ticket.summary) || ticket.key;
  const body = clip(`Created from ${ticket.key}: ${ticket.url}\n\n${ticket.description}`.trim(), BODY_MAX);

  switch (target.kind) {
    case "issue": {
      const issue = await gateways.issues.create(target.repo.id, {
        title,
        body,
        ...(target.projectId ? { projectV2Ids: [target.projectId] } : {}),
      });
      return {
        githubKind: "issue",
        owner: target.owner,
        repository: target.repository,
        contentNodeId: issue.id,
        // Read back by boardItemOf after the write, best effort: the read cannot refuse the issue that now exists.
        itemNodeId: null,
        projectNodeId: target.projectId,
        remote: { url: issue.url, title: `GitHub issue #${issue.number}` },
        text: `Created on GitHub: ${issue.url}`,
      };
    }
    case "discussion": {
      const discussion = await gateways.discussions.create(target.repo.id, { categoryId: target.categoryId, title, body });
      return {
        githubKind: "discussion",
        owner: target.owner,
        repository: target.repository,
        contentNodeId: discussion.id,
        itemNodeId: null,
        projectNodeId: null,
        remote: { url: discussion.url, title: `GitHub discussion #${discussion.number}` },
        text: `Created on GitHub: ${discussion.url}`,
      };
    }
    case "draft": {
      const item = await gateways.projects.createDraft(target.projectId, title, body);
      return {
        githubKind: "draft",
        owner: target.owner,
        repository: null,
        contentNodeId: item.content.type === "DRAFT_ISSUE" ? item.content.id : null,
        itemNodeId: item.id,
        projectNodeId: target.projectId,
        remote: null,
        text: `Created as a draft on the GitHub project #${target.number}.`,
      };
    }
  }
}

/**
 * The board item of a new issue, read back once the issue exists (F8-edge). Best effort: a failed read is logged by its
 * error name and gives null, and the link is still stored, without the item id.
 */
async function boardItemOf(
  deps: TrackerDeps,
  provider: TrackerProvider,
  gateways: ActingGateways,
  issueId: string,
  projectId: string,
): Promise<string | null> {
  try {
    const detail = await gateways.issues.getByNodeId(issueId);
    return detail?.projectItems.find((item) => item.projectId === projectId)?.id ?? null;
  } catch (err) {
    warnError(deps, provider, "board item: not read", err);
    return null;
  }
}

/**
 * The new item's board Status (R4-applied-status). The route's initialStatus is set first. On a route with syncStatus, the
 * option for the ticket's current category is set after it, so a ticket already in progress is created in progress. A status
 * event can reach open.project before the created job runs, and is dropped then, so creation applies the state itself.
 * Best effort: a failure here never fails the creation.
 */
async function applyBoardStatus(
  deps: TrackerDeps,
  provider: TrackerProvider,
  gateways: ActingGateways,
  route: TrackerRoute,
  category: StatusCategory,
  projectId: string,
  itemId: string | null,
): Promise<void> {
  const initial = route.initialStatus;
  let written: string | null = null;
  if (initial !== null) {
    written = await setBoardStatus(deps, provider, gateways, projectId, itemId, "initial status", (options) => options.find((o) => o.name === initial) ?? null);
  }
  // When the ticket's category maps to the option the initial status just set, the board already holds it: no second write.
  if (route.syncStatus) {
    await setBoardStatus(deps, provider, gateways, projectId, itemId, "current status", (options) => optionForCategory(options, category), written);
  }
}

/**
 * Sets the board's Status field to the option `pick` returns. Each refusal is logged by its reason, and any other failure by
 * error name only (F8-edge). Nothing is thrown, so the creation stands.
 */
async function setBoardStatus(
  deps: TrackerDeps,
  provider: TrackerProvider,
  gateways: ActingGateways,
  projectId: string,
  itemId: string | null,
  label: string,
  pick: (options: StatusOption[]) => StatusOption | null,
  alreadySet: string | null = null,
): Promise<string | null> {
  if (itemId === null) {
    warn(deps, provider, `${label}: no board item`);
    return null;
  }
  try {
    const fields = await gateways.projects.getProjectFields(projectId);
    const field = fields.find((f) => f.name === "Status" && f.options !== undefined);
    const options = field?.options;
    const option = options ? pick(options) : null;
    if (!field || !option) {
      warn(deps, provider, `${label}: not on the board`);
      return null;
    }
    // The option is already on the board from an earlier write of this creation: nothing to do, and nothing to log.
    if (option.id === alreadySet) return option.id;
    await gateways.projects.setStatus(projectId, itemId, field.id, option.id);
    return option.id;
  } catch (err) {
    warnError(deps, provider, `${label}: not applied`, err);
    return null;
  }
}

/** Best effort (D-g, rule 8): each call is tried on its own and a failure is logged, never thrown. */
async function notify(deps: TrackerDeps, adapter: TrackerAdapter, externalId: string, created: Created): Promise<void> {
  const provider = adapter.provider;
  if (created.remote && created.contentNodeId !== null) {
    try {
      await adapter.addRemoteLink(externalId, {
        globalId: `open.project:${created.contentNodeId}`,
        url: created.remote.url,
        title: created.remote.title,
      });
    } catch (err) {
      warn(deps, provider, "notify: remote link", statusOf(err));
    }
  }
  try {
    await adapter.comment(externalId, created.text);
  } catch (err) {
    warn(deps, provider, "notify: comment", statusOf(err));
  }
}

/** The creator's acting gateways, or null when their GitHub sign-in has expired (ReauthRequired). */
async function actingFor(deps: TrackerDeps, githubId: number): Promise<ActingGateways | null> {
  try {
    return await deps.forUser(githubId);
  } catch (err) {
    if (isReauthError(err)) return null;
    throw err;
  }
}

function statusOf(err: unknown): number | null {
  return err instanceof GitHubRequestError || err instanceof TrackerError ? err.status : null;
}

function cleanTitle(summary: string): string {
  return clip(summary.replace(/\r\n|\r|\n/g, " ").trim(), TITLE_MAX);
}

/** Cuts text to a number of characters, not UTF-16 units, so no surrogate pair is split. */
function clip(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

function clock(deps: TrackerDeps): number {
  return (deps.now ?? Date.now)();
}

/** Logs why nothing was created (the reason only) and returns the outcome. */
function skipped(deps: TrackerDeps, provider: TrackerProvider, reason: string, outcome: CreateOutcome): CreateOutcome {
  deps.log?.info?.({ provider, reason }, "tracker create skipped");
  return outcome;
}

function warn(deps: TrackerDeps, provider: TrackerProvider, reason: string, status: number | null = null): void {
  deps.log?.warn({ provider, reason, status }, "tracker create");
}

/** Logs a best-effort failure by the error's name only (F8-edge): never its message, ids or ticket text. */
function warnError(deps: TrackerDeps, provider: TrackerProvider, reason: string, err: unknown): void {
  deps.log?.warn({ provider, reason, error: err instanceof Error ? err.name : "Error" }, "tracker create");
}
