// Pull request quick actions (DESIGN.md 3.9, rule 7, D38). Each step re-reads the pull request as the clicking
// person (ADR 0003). Approve and merge carry the head oid that was shown; a moved head refuses the action and
// shows the current state. Merges run the release gates and are refused into the main branch (web-only, D38),
// and for repositories without a REPO_GATES entry (default-deny, DESIGN.md 5.4).
import {
  evaluateGates,
  HeadMovedError,
  type ActingGateways,
  type GateResult,
  type PullDetail,
  type RepoGateConfig,
} from "@open-project/core";
import {
  actingAs,
  clip,
  DISCORD_LIMIT,
  ephemeralMessage,
  escapeText,
  gateConfigFor,
  repositoryFromUrl,
  splitRepo,
  UserFacingError,
  visibilityWarning,
} from "./common";
import { encodeCustomId, OPS } from "./custom-id";
import type { ActionRow, DiscordDeps, Interaction, Reply } from "./interactions";

const HEX40 = /^[0-9a-f]{40}$/;
const METHOD_CODES = { M: "MERGE", S: "SQUASH", R: "REBASE" } as const;
type MethodCode = keyof typeof METHOD_CODES;
type Method = (typeof METHOD_CODES)[MethodCode];
const METHOD_ORDER: Method[] = ["SQUASH", "MERGE", "REBASE"];
const METHOD_LABEL: Record<Method, string> = { MERGE: "Merge commit", SQUASH: "Squash and merge", REBASE: "Rebase and merge" };
/** Changed files read for the changelog gate: 30 pages of 100 (the gateway caps at 3,000). */
const MAX_FILE_PAGES = 30;

type Button = Extract<Interaction, { kind: "button" }>;
type Modal = Extract<Interaction, { kind: "modal" }>;

function codeFor(method: Method): MethodCode {
  return (Object.keys(METHOD_CODES) as MethodCode[]).find((k) => METHOD_CODES[k] === method)!;
}

/** "Shown as public" flag carried by confirm buttons, re-checked against GitHub on the click (DESIGN.md 5.0). */
function visFlag(visibility: string | null): "P" | "N" {
  return visibility === "PUBLIC" ? "P" : "N";
}

export function pullLine(pr: Pick<PullDetail, "number" | "title" | "url">, repository: string): string {
  return `[${escapeText(repository)}#${pr.number}](<${pr.url}>) ${escapeText(pr.title)}`;
}

/** Builds a custom id, or null when the ids do not fit Discord's 100 characters (the button is then left out). */
function idOrNull(op: string, ...parts: string[]): string | null {
  try {
    return encodeCustomId(op, ...parts);
  } catch {
    return null;
  }
}

/**
 * Quick-action buttons for an open, ready pull request: approve, request changes, and merge when a gate
 * configuration exists and the base is not the main branch (D38). Always ends with a link to GitHub.
 */
export function pullActionRows(pr: PullDetail, config: RepoGateConfig | null): ActionRow[] {
  const buttons: ActionRow["buttons"] = [];
  if (pr.state === "OPEN" && !pr.isDraft && pr.headOid && HEX40.test(pr.headOid)) {
    const approve = idOrNull(OPS.prApprove, pr.id, pr.headOid);
    const changes = idOrNull(OPS.prChanges, pr.id);
    if (approve) buttons.push({ customId: approve, label: "Approve", style: "success" });
    if (changes) buttons.push({ customId: changes, label: "Request changes", style: "danger" });
    if (config && pr.baseRef !== config.mainBranch) {
      const merge = idOrNull(OPS.prMerge, pr.id, pr.headOid);
      if (merge) buttons.push({ customId: merge, label: "Merge", style: "primary" });
    }
  }
  buttons.push({ url: pr.url, label: "Open on GitHub", style: "link" });
  return [{ buttons }];
}

/** The ephemeral card for /pr show. */
export function pullCard(pr: PullDetail, repository: string, config: RepoGateConfig | null): Extract<Reply, { type: "message" }> {
  const lines = [
    `🔀 ${pullLine(pr, repository)}`,
    `${pr.state.toLowerCase()}${pr.isDraft ? " (draft)" : ""} · into ${escapeText(pr.baseRef)} from ${escapeText(pr.headRef)}`,
    `Review: ${pr.reviewDecision ? pr.reviewDecision.toLowerCase().replace(/_/g, " ") : "none"} · Checks: ${pr.checksState?.toLowerCase() ?? "none"}`,
  ];
  return { type: "message", content: clip(lines.join("\n"), DISCORD_LIMIT), ephemeral: true, components: pullActionRows(pr, config) };
}

interface PullContext {
  githubId: number;
  gw: ActingGateways;
  pr: PullDetail;
  repository: string;
  owner: string;
  name: string;
  login: string | null;
}

/** Re-reads the pull request as the clicker. Refuses closed pull requests and unreadable ones. */
async function readPull(deps: DiscordDeps, userId: string, pullId: string): Promise<PullContext> {
  const { githubId, gw } = await actingAs(deps, userId);
  const pr = await gw.pulls.getByNodeId(pullId);
  if (!pr) throw new UserFacingError("You can't see this pull request on GitHub.");
  const repository = repositoryFromUrl(pr.url);
  const parsed = repository ? splitRepo(repository) : null;
  if (!repository || !parsed) throw new UserFacingError("This pull request's repository could not be read.");
  if (pr.state !== "OPEN") throw new UserFacingError(`${repository}#${pr.number} is ${pr.state.toLowerCase()}.`);
  const user = await deps.store.getUser(githubId);
  return { githubId, gw, pr, repository, owner: parsed.owner, name: parsed.name, login: user?.login ?? null };
}

async function visibilityOf(ctx: PullContext): Promise<string | null> {
  return (await ctx.gw.repos.getRepo(ctx.owner, ctx.name)).visibility;
}

function headMoved(ctx: PullContext, deps: DiscordDeps): { content: string; components: ActionRow[] } {
  return {
    content: `The pull request has new commits since this was shown, so nothing was done. Here is the current state:\n🔀 ${pullLine(ctx.pr, ctx.repository)}`,
    components: pullActionRows(ctx.pr, gateConfigFor(deps.repoGates, ctx.repository)),
  };
}

function sameLogin(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

function parseHead(parts: string[], index: number): string {
  const oid = parts[index] ?? "";
  if (!HEX40.test(oid)) throw new UserFacingError("This button is no longer valid.");
  return oid;
}

// ---- approve: pa (show a confirmation) then pac (submit) ----

export async function approveStart(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [pullId] = parts;
  const oid = parseHead(parts, 1);
  const ctx = await readPull(deps, i.userId, pullId!);
  if (ctx.pr.headOid !== oid) return ephemeralMessage(headMoved(ctx, deps).content, { components: headMoved(ctx, deps).components });
  if (sameLogin(ctx.login, ctx.pr.author)) return ephemeralMessage("You cannot approve your own pull request.");
  const visibility = await visibilityOf(ctx);
  const confirm = encodeCustomId(OPS.prApproveConfirm, ctx.pr.id, oid, visFlag(visibility));
  const warning = visibilityWarning(visibility, ctx.repository, "Your approval");
  return ephemeralMessage([`Approve ${pullLine(ctx.pr, ctx.repository)} as **${escapeText(ctx.login ?? "you")}**?`, warning].filter(Boolean).join("\n"), {
    components: [{ buttons: [{ customId: confirm, label: "Approve", style: "success" }] }],
  });
}

export async function approveConfirm(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [pullId, , shown] = parts;
  const oid = parseHead(parts, 1);
  const ctx = await readPull(deps, i.userId, pullId!);
  if (ctx.pr.headOid !== oid) return { type: "update", ...headMoved(ctx, deps) };
  if (sameLogin(ctx.login, ctx.pr.author)) return { type: "update", content: "You cannot approve your own pull request.", components: [] };
  const visibility = await visibilityOf(ctx);
  if (visibility === "PUBLIC" && shown !== "P") {
    return { type: "update", content: "This repository became public after the confirmation was shown. Start again to see the warning.", components: [] };
  }
  // The oid the confirmation showed goes to GitHub as commitOID, so a push after the check cannot ride on it.
  await ctx.gw.pulls.submitReview(ctx.pr.id, { event: "APPROVE", expectedHeadOid: oid });
  return { type: "update", content: `✅ You approved ${pullLine(ctx.pr, ctx.repository)}.`, components: [] };
}

// ---- request changes: prc (modal) then prm (submit with a body) ----

export const REVIEW_BODY_FIELD = "body";

/** The modal must be the first response (no deferral), so this step reads nothing from GitHub. */
export async function requestChangesStart(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [pullId] = parts;
  if (!pullId) return ephemeralMessage("This button is no longer valid.");
  if ((await deps.store.githubIdForDiscord(i.userId)) === null) return ephemeralMessage("Link your GitHub account first with `/link`.");
  return {
    type: "modal",
    customId: encodeCustomId(OPS.prChangesModal, pullId),
    title: "Request changes on GitHub",
    fields: [{ id: REVIEW_BODY_FIELD, label: "Review (public on public repositories)", style: "paragraph", required: true, maxLength: 4000 }],
  };
}

export async function requestChangesSubmit(deps: DiscordDeps, i: Modal, parts: string[]): Promise<Reply> {
  const [pullId] = parts;
  const body = (i.fields[REVIEW_BODY_FIELD] ?? "").trim();
  if (!body) return ephemeralMessage("A request for changes needs a comment.");
  const ctx = await readPull(deps, i.userId, pullId!);
  const visibility = await visibilityOf(ctx);
  if (visibility !== "PUBLIC") {
    await ctx.gw.pulls.submitReview(ctx.pr.id, { event: "REQUEST_CHANGES", body });
    return ephemeralMessage(`You requested changes on ${pullLine(ctx.pr, ctx.repository)}.`);
  }
  // A review on a PUBLIC repository is public content (rule 6, DESIGN.md 5.0): the body waits in the draft
  // store behind a confirmation that shows the warning.
  const draft: ChangesDraft = { stage: "changes", userId: i.userId, pullId: ctx.pr.id, body };
  const id = deps.drafts.put(draft);
  const warning = visibilityWarning(visibility, ctx.repository, "Your review");
  return ephemeralMessage([`Request changes on ${pullLine(ctx.pr, ctx.repository)} as **${escapeText(ctx.login ?? "you")}**?`, warning].join("\n"), {
    components: [{ buttons: [{ customId: encodeCustomId(OPS.prChangesConfirm, id, visFlag(visibility)), label: "Request changes", style: "danger" }] }],
  });
}

interface ChangesDraft {
  stage: "changes";
  userId: string;
  pullId: string;
  body: string;
}

/** pcc: re-reads the pull request and its repository's visibility as the clicker, then submits the review. */
export async function requestChangesConfirm(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [id, shown] = parts;
  const peeked = deps.drafts.peek<ChangesDraft>(id ?? "");
  if (!peeked || peeked.stage !== "changes") return { type: "update", content: "This confirmation expired. Use the button again.", components: [] };
  if (peeked.userId !== i.userId) return ephemeralMessage("This confirmation belongs to someone else.");
  const draft = deps.drafts.take<ChangesDraft>(id!)!;
  const ctx = await readPull(deps, i.userId, draft.pullId);
  const visibility = await visibilityOf(ctx);
  if (visibility === "PUBLIC" && shown !== "P") {
    return { type: "update", content: "This repository became public after the confirmation was shown. Start again to see the warning.", components: [] };
  }
  await ctx.gw.pulls.submitReview(ctx.pr.id, { event: "REQUEST_CHANGES", body: draft.body });
  return { type: "update", content: `You requested changes on ${pullLine(ctx.pr, ctx.repository)}.`, components: [] };
}

// ---- merge: pm (gates and a confirmation) then pmc (merge) ----

async function changedFiles(ctx: PullContext): Promise<string[]> {
  const out: string[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const files = await ctx.gw.pulls.files(ctx.owner, ctx.name, ctx.pr.number, page, 100);
    out.push(...files.map((f) => f.path));
    if (files.length < 100) break;
  }
  return out;
}

/** The gate inputs a staging merge needs. Main is refused before this runs (D38), so no version data is read. */
export async function evaluateForDiscord(ctx: PullContext, config: RepoGateConfig, method: Method | null): Promise<GateResult> {
  const needsFiles = config.changelogFile !== null && ctx.pr.baseRef === config.stagingBranch;
  return evaluateGates({
    config,
    baseRef: ctx.pr.baseRef,
    headRef: ctx.pr.headRef,
    isDraft: ctx.pr.isDraft,
    state: ctx.pr.state,
    mergeable: ctx.pr.mergeable,
    authorLogin: ctx.pr.author,
    isCrossRepository: ctx.pr.isCrossRepository,
    headRepository: ctx.pr.headRepository,
    mergeStateStatus: ctx.pr.mergeStateStatus,
    allowedMethods: ctx.pr.allowedMergeMethods,
    method,
    viewerDidAuthor: sameLogin(ctx.login, ctx.pr.author),
    viewerLogin: ctx.login,
    changedFiles: needsFiles ? await changedFiles(ctx) : [],
    checks: ctx.pr.checks,
    headVersion: null,
    mainUnreleasedHasEntries: null,
    headVersionHasEntries: null,
    confirm: null,
  });
}

function failingGates(result: GateResult): string {
  return result.gates
    .filter((g) => !g.passed)
    .map((g) => `• ❌ ${escapeText(g.message)}`)
    .join("\n");
}

/** Refusals that apply before any gate: no configuration (default-deny) and the main branch (D38). */
function mergeRefusal(ctx: PullContext, config: RepoGateConfig | null): string | null {
  if (!config) return `Merging from Discord needs a release gate configuration for ${ctx.repository}. Merge on the web or on GitHub instead.`;
  if (ctx.pr.baseRef === config.mainBranch) {
    return `Merges into ${config.mainBranch} are made on the web only, with the typed version confirmation. Discord cannot merge this pull request.`;
  }
  return null;
}

export async function mergeStart(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [pullId] = parts;
  const oid = parseHead(parts, 1);
  const ctx = await readPull(deps, i.userId, pullId!);
  if (ctx.pr.headOid !== oid) return ephemeralMessage(headMoved(ctx, deps).content, { components: headMoved(ctx, deps).components });
  const config = gateConfigFor(deps.repoGates, ctx.repository);
  const refusal = mergeRefusal(ctx, config);
  if (refusal) return ephemeralMessage(refusal);

  const methods = METHOD_ORDER.filter((m) => ctx.pr.allowedMergeMethods.includes(m));
  const result = await evaluateForDiscord(ctx, config!, methods[0] ?? null);
  if (!result.ok) {
    return ephemeralMessage(`${pullLine(ctx.pr, ctx.repository)} cannot be merged yet:\n${failingGates(result)}`);
  }
  const visibility = await visibilityOf(ctx);
  const warning = visibilityWarning(visibility, ctx.repository, "The merge");
  const buttons = methods
    .map((m) => {
      const id = idOrNull(OPS.prMergeConfirm, ctx.pr.id, oid, codeFor(m), visFlag(visibility));
      return id ? { customId: id, label: METHOD_LABEL[m], style: "primary" as const } : null;
    })
    .filter((b): b is NonNullable<typeof b> => b !== null);
  const passed = `All ${result.gates.length} release gates pass.`;
  return ephemeralMessage(
    [`Merge ${pullLine(ctx.pr, ctx.repository)} into ${escapeText(ctx.pr.baseRef)}?`, passed, warning].filter(Boolean).join("\n"),
    { components: [{ buttons }] },
  );
}

export async function mergeConfirm(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [pullId, , code, shown] = parts;
  const oid = parseHead(parts, 1);
  const method = METHOD_CODES[code as MethodCode];
  if (!method) return { type: "update", content: "This button is no longer valid.", components: [] };
  const ctx = await readPull(deps, i.userId, pullId!);
  if (ctx.pr.headOid !== oid) return { type: "update", ...headMoved(ctx, deps) };
  const config = gateConfigFor(deps.repoGates, ctx.repository);
  const refusal = mergeRefusal(ctx, config);
  if (refusal) return { type: "update", content: refusal, components: [] };
  const result = await evaluateForDiscord(ctx, config!, method);
  if (!result.ok) {
    return { type: "update", content: `${pullLine(ctx.pr, ctx.repository)} cannot be merged:\n${failingGates(result)}`, components: [] };
  }
  const visibility = await visibilityOf(ctx);
  if (visibility === "PUBLIC" && shown !== "P") {
    return { type: "update", content: "This repository became public after the confirmation was shown. Start again to see the warning.", components: [] };
  }
  try {
    await ctx.gw.pulls.merge(ctx.pr.id, { method, expectedHeadOid: oid });
  } catch (err) {
    if (err instanceof HeadMovedError) return { type: "update", ...headMoved(ctx, deps) };
    throw err;
  }
  return { type: "update", content: `✅ Merged ${pullLine(ctx.pr, ctx.repository)} (${METHOD_LABEL[method].toLowerCase()}).`, components: [] };
}
