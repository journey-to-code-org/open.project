// Discord notifier (DESIGN.md 3.9, D8, D9, D30, D31, D45): project-item changes to channels that track the project,
// and pull request and release notices to channels that track the repository. The notifier is read-only toward GitHub
// (ADR 0004): it reads as the linking person, so GitHub decides what they may see, and it describes only
// repositories whose visibility is PUBLIC. Quick-action buttons on a notice act as whoever clicks them.
import { NotFoundError, type ActingGateways, type RepoGateConfig } from "@open-project/core";
import type { Store } from "@open-project/store";
import type { JobEvent, JobEventSink, Logger } from "@open-project/sync";
import { clip, describeItem, escapeText, gateConfigFor, splitRepo } from "./common";
import type { ActionRow } from "./interactions";
import { pullActionRows, pullLine } from "./pull-actions";

export interface NotifierDeps {
  store: Store;
  /** Acts as the linking person (D9). */
  forUser(githubId: number): Promise<ActingGateways>;
  /**
   * Posts one message, with optional buttons. Throws when Discord refuses. A 403 or 404 (the error's `status`)
   * is counted, and the third in a row unmaps the channel; any other error makes that channel's job retry.
   */
  send(channelId: string, content: string, components?: ActionRow[]): Promise<void>;
  log: Logger;
  now: () => number;
  /** REPO_GATES entries: a notice offers Merge only for a configured repository and a base that is not main. */
  repoGates?: RepoGateConfig[];
}

/** Linker reads are cached this long (D31). */
export const AUDIENCE_CACHE_MS = 5 * 60_000;
/** Consecutive 403 or 404 send failures that unmap a channel. */
export const UNMAP_AFTER_FAILURES = 3;

const VERBS: Record<string, string> = {
  created: "added",
  edited: "updated",
  converted: "promoted to an issue",
  archived: "archived",
  restored: "restored",
  deleted: "removed",
  reordered: "moved",
};

export type LineResult = { text: string; components?: ActionRow[] } | { skipped: string };

const caches = new WeakMap<NotifierDeps, Map<string, { readable: boolean; expiresAt: number }>>();
const failures = new WeakMap<NotifierDeps, Map<string, number>>();

function perDeps<V>(map: WeakMap<NotifierDeps, Map<string, V>>, deps: NotifierDeps): Map<string, V> {
  let c = map.get(deps);
  if (!c) {
    c = new Map();
    map.set(deps, c);
  }
  return c;
}

/** Whether the linking person can still read the project. NotFound means no; other errors propagate. */
export async function linkerCanReadProject(deps: NotifierDeps, githubId: number, projectId: string): Promise<boolean> {
  const cache = perDeps(caches, deps);
  const key = `${githubId}|${projectId}`;
  const now = deps.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) return hit.readable;
  let readable: boolean;
  try {
    await (await deps.forUser(githubId)).projects.getProjectOwner(projectId);
    readable = true;
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
    readable = false;
  }
  cache.set(key, { readable, expiresAt: now + AUDIENCE_CACHE_MS });
  return readable;
}

/**
 * The audience rule (D31): a line is produced only for an item in a PUBLIC repository, read as the linking
 * person. Drafts have no repository and deleted items cannot be checked, so neither produces output.
 * Private, internal and unreadable content produce nothing, not even generic text.
 */
export async function projectLine(deps: NotifierDeps, event: JobEvent, mapping: { projectId: string; linkedBy: number }): Promise<LineResult> {
  if (event.subject !== "project_item" || !event.nodeId) return { skipped: "not a project item" };
  if (!(await linkerCanReadProject(deps, mapping.linkedBy, mapping.projectId))) {
    return { skipped: "linking person cannot read the project" };
  }
  if (event.action === "deleted") return { skipped: "deleted items cannot be checked for visibility" };

  let item;
  try {
    item = await (await deps.forUser(mapping.linkedBy)).projects.getItem(event.nodeId);
  } catch (err) {
    if (err instanceof NotFoundError) return { skipped: "item not readable by the linking person" };
    throw err;
  }
  const c = item.content;
  if (c.type === "REDACTED") return { skipped: "item redacted for the linking person" };
  if (c.type === "DRAFT_ISSUE") return { skipped: "drafts are not repository content" };

  const parsed = splitRepo(c.repository);
  if (!parsed) return { skipped: "unexpected repository name" };
  const repo = await (await deps.forUser(mapping.linkedBy)).repos.getRepo(parsed.owner, parsed.name);
  if (repo.visibility !== "PUBLIC") return { skipped: "repository is not public" };

  // D8: the actor is never named. D9: titles come from this read.
  const verb = VERBS[event.action] ?? event.action;
  const status = event.action === "edited" && item.status ? ` → **${item.status.name}**` : "";
  return { text: `Someone ${verb} ${describeItem(item)}${status}` };
}

const PR_NOTICES: Record<string, string> = {
  opened: "🔀 Pull request opened:",
  ready_for_review: "🔀 Pull request ready for review:",
  review_requested: "👀 Review requested on",
  closed: "✅ Pull request merged:",
};

/**
 * A pull request notice for a channel that tracks the event's repository (D30). Read as the person who mapped
 * the repository; PUBLIC repositories only (D31); closed means merged, and a closed-unmerged PR sends nothing.
 * The actor and requested reviewers are not named (D8).
 */
export async function pullNotice(deps: NotifierDeps, channelId: string, event: JobEvent): Promise<LineResult> {
  if (event.subject !== "pull_request" || !event.nodeId || !event.repositoryNodeId) return { skipped: "not a pull request" };
  const prefix = PR_NOTICES[event.action];
  if (!prefix) return { skipped: "pull request action has no notice" };
  const mapping = (await deps.store.reposForChannel(channelId)).find((r) => r.repositoryNodeId === event.repositoryNodeId);
  if (!mapping) return { skipped: "repository not tracked by this channel" };
  const parsed = splitRepo(mapping.repositoryFullName);
  if (!parsed) return { skipped: "unexpected repository name" };

  const gw = await deps.forUser(mapping.linkedBy);
  let repo;
  try {
    repo = await gw.repos.getRepo(parsed.owner, parsed.name);
  } catch (err) {
    if (err instanceof NotFoundError) return { skipped: "linking person cannot read the repository" };
    throw err;
  }
  if (repo.id !== event.repositoryNodeId) return { skipped: "repository mapping no longer matches" };
  if (repo.visibility !== "PUBLIC") return { skipped: "repository is not public" };

  const pr = await gw.pulls.getByNodeId(event.nodeId);
  if (!pr) return { skipped: "pull request not readable by the linking person" };
  if (event.action === "closed" && pr.state !== "MERGED") return { skipped: "closed without merging" };

  const text = `${prefix} ${pullLine(pr, repo.nameWithOwner)}${pr.isDraft ? " (draft)" : ""}`;
  const components = event.action === "closed" ? [{ buttons: [{ url: pr.url, label: "Open on GitHub", style: "link" as const }] }] : pullActionRows(pr, gateConfigFor(deps.repoGates, repo.nameWithOwner));
  return { text, components };
}

/**
 * A release notice for a channel that tracks the event's repository (D45). Same rules as a pull request notice: read
 * as the person who mapped the repository, PUBLIC repositories only (D31), no actor named (D8). Only `published` sends,
 * so a release is announced once; drafts send nothing. Release notes are never copied, only the tag, name and link.
 */
export async function releaseNotice(deps: NotifierDeps, channelId: string, event: JobEvent): Promise<LineResult> {
  if (event.subject !== "release" || !event.nodeId || !event.repositoryNodeId) return { skipped: "not a release" };
  // GitHub: "published" is sent when "a release, pre-release, or draft of a release is published"; "released" and
  // "prereleased" can follow for the same release. Only "published" sends, so each release is announced once.
  if (event.action !== "published") return { skipped: "release action has no notice" };
  const mapping = (await deps.store.reposForChannel(channelId)).find((r) => r.repositoryNodeId === event.repositoryNodeId);
  if (!mapping) return { skipped: "repository not tracked by this channel" };
  const parsed = splitRepo(mapping.repositoryFullName);
  if (!parsed) return { skipped: "unexpected repository name" };

  const gw = await deps.forUser(mapping.linkedBy);
  let repo;
  try {
    repo = await gw.repos.getRepo(parsed.owner, parsed.name);
  } catch (err) {
    if (err instanceof NotFoundError) return { skipped: "linking person cannot read the repository" };
    throw err;
  }
  if (repo.id !== event.repositoryNodeId) return { skipped: "repository mapping no longer matches" };
  if (repo.visibility !== "PUBLIC") return { skipped: "repository is not public" };

  const release = await gw.repos.getReleaseByNodeId(event.nodeId);
  if (!release || release.repositoryId !== repo.id) return { skipped: "release not readable by the linking person" };
  if (release.isDraft) return { skipped: "draft release" };

  const label = release.name && release.name.trim() && release.name.trim() !== release.tagName ? ` · ${escapeText(clip(release.name.trim(), 120))}` : "";
  const kind = release.isPrerelease ? "Pre-release" : "Released";
  const text = `🚀 ${kind} **${escapeText(release.tagName)}**${label} in ${escapeText(repo.nameWithOwner)}`;
  return { text, components: [{ buttons: [{ url: release.url, label: "Open release", style: "link" as const }] }] };
}

function statusOf(err: unknown): number | null {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : null;
}

/**
 * Unmaps a channel Discord keeps refusing: the project, the repositories and the schedules. The person who linked
 * the project gets an owner notice first (DESIGN.md 2.4, 3.9). A failed notice write must not stop the unmap.
 */
async function unmapChannel(deps: NotifierDeps, channelId: string): Promise<void> {
  const mapping = await deps.store.getChannelProject(channelId);
  if (mapping) {
    try {
      await deps.store.addOwnerNotice({ githubId: mapping.linkedBy, kind: "discord-unmapped", subjectId: channelId, projectNodeId: mapping.projectId, now: deps.now() });
    } catch (err) {
      deps.log.warn({ channelId, err: err instanceof Error ? err.name : "Error" }, "discord: owner notice not written; unmapping anyway");
    }
  }
  await deps.store.clearChannelProject(channelId);
  for (const r of await deps.store.reposForChannel(channelId)) await deps.store.removeChannelRepo(channelId, r.repositoryFullName);
  for (const s of await deps.store.schedulesForChannel(channelId)) await deps.store.deleteSchedule(s.id);
}

/**
 * Sends and counts. 403 and 404 are caught and counted inside the sink; the third in a row unmaps the channel
 * (DESIGN.md 3.9). Other errors are thrown, so only this channel's job retries.
 */
async function sendCounted(deps: NotifierDeps, channelId: string, text: string, components?: ActionRow[]): Promise<"sent" | "skipped"> {
  const counts = perDeps(failures, deps);
  try {
    if (components) await deps.send(channelId, text, components);
    else await deps.send(channelId, text);
  } catch (err) {
    const status = statusOf(err);
    if (status !== 403 && status !== 404) throw err;
    const count = (counts.get(channelId) ?? 0) + 1;
    if (count >= UNMAP_AFTER_FAILURES) {
      counts.delete(channelId);
      await unmapChannel(deps, channelId);
      deps.log.warn({ channelId, status, failures: count }, "discord: channel unmapped after repeated refusals");
    } else {
      counts.set(channelId, count);
      await setFailureCount(deps, channelId, count);
      deps.log.warn({ channelId, status, failures: count }, "discord: send refused; counted");
    }
    return "skipped";
  }
  if (counts.has(channelId)) {
    counts.delete(channelId);
    await setFailureCount(deps, channelId, 0);
  }
  return "sent";
}

/**
 * Writes the failure count only. titlesDisabled and ownerNoticePending are set by the reconcile check when the linking
 * person loses access, and a send result must not clear them. The store writes just the count, so a change of those
 * flags that lands during the send is kept (R3-discord-notifier).
 */
async function setFailureCount(deps: NotifierDeps, channelId: string, failureCount: number): Promise<void> {
  await deps.store.setChannelFailureCount("discord", channelId, failureCount);
}

/** Delivers one event to one channel. Resolves with what happened; throws on a send failure other than 403 or 404. */
export async function deliverToChannel(deps: NotifierDeps, channelId: string, event: JobEvent): Promise<"sent" | "skipped"> {
  let result: LineResult;
  if (event.subject === "pull_request") {
    result = await pullNotice(deps, channelId, event);
  } else if (event.subject === "release") {
    result = await releaseNotice(deps, channelId, event);
  } else {
    const mapping = await deps.store.getChannelProject(channelId);
    if (!mapping) {
      deps.log.info?.({ channelId, kind: event.kind }, "discord: channel no longer tracks a project; nothing sent");
      return "skipped";
    }
    if (!event.projectNodeId || mapping.projectId !== event.projectNodeId) return "skipped";
    // Set by the reconcile check when the linking person lost access (ADR 0007): a flagged mapping sends nothing
    // until access returns. /unlink does not flag: it removes the channel's mapping, so the channel is unmapped.
    if ((await deps.store.getChannelFlags("discord", channelId))?.titlesDisabled) {
      deps.log.info?.({ channelId, kind: event.kind }, "discord: titles disabled for this channel; nothing sent");
      return "skipped";
    }
    result = await projectLine(deps, event, mapping);
  }
  if ("skipped" in result) {
    deps.log.info?.({ channelId, kind: event.kind, reason: result.skipped }, "discord: nothing sent");
    return "skipped";
  }
  return sendCounted(deps, channelId, result.text, result.components);
}

/** One sink per channel (DESIGN.md 4.2): each channel has its own job, so only the failing channel retries. */
export function discordChannelSink(deps: NotifierDeps, channelId: string): JobEventSink {
  return {
    name: `discord:${channelId}`,
    async handle(event: JobEvent) {
      await deliverToChannel(deps, channelId, event);
    },
  };
}

/**
 * Fan-out sink for every channel that tracks the event's project. Failures are logged per channel, not
 * dropped, and not rethrown, so a retry does not resend to channels that already received the message.
 * Kept for the legacy inline pipeline; the outbox uses discordChannelSink.
 */
export function discordNotifier(deps: NotifierDeps): JobEventSink {
  return {
    name: "discord",
    async handle(event: JobEvent) {
      if (event.subject !== "project_item" || !event.projectNodeId) return;
      const channels = await deps.store.channelsForProject(event.projectNodeId);
      const results = await Promise.allSettled(channels.map((c) => deliverToChannel(deps, c.channelId, event)));
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          deps.log.error(
            { err: r.reason, channelId: channels[i]?.channelId, kind: event.kind, deliveryId: event.deliveryId },
            "discord notifier: send failed",
          );
        }
      });
    },
  };
}

/** The outbox job names for an event (DESIGN.md 6.1): one discord:<channelId> per tracking channel. */
export async function discordSinkNames(store: Store, event: JobEvent): Promise<string[]> {
  const ids = new Set<string>();
  if (event.subject === "project_item" && event.projectNodeId) {
    for (const m of await store.channelsForProject(event.projectNodeId)) ids.add(m.channelId);
  }
  if ((event.subject === "pull_request" || event.subject === "release") && event.repositoryNodeId) {
    for (const r of await store.channelsForRepo(event.repositoryNodeId)) ids.add(r.channelId);
  }
  return [...ids].sort().map((id) => `discord:${id}`);
}
