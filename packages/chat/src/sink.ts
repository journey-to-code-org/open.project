// The chat sink: project item changes to the Slack and Teams channels mapped to the project
// (DESIGN.md 3.10, 4.6, D8, D9, D31, rules 3, 5, 9, 24 and 25).
//
// - One sink per mapping, named chat:<id>, so each channel has its own outbox job and only a failing channel
//   retries (section 3.2). A failed send throws; the outbox stores fixed text with the status code only.
// - Everything shown is read from GitHub as the linking person (the mapping's creator), never with an
//   installation token (D9). Titles appear only for PUBLIC repositories; private, internal, draft, redacted
//   and unreadable items produce no output at all (D31).
// - Each send re-checks that the linking person can still read the project (cached five minutes). When they
//   cannot, nothing is sent and the mapping is flagged (titles disabled, owner notice pending).
// - The sink never writes to GitHub (ADR 0004): it only calls read methods.
import type { ActingGateways } from "@open-project/core";
import type { Store } from "@open-project/store";
import { sanitizeError, type JobEvent, type JobEventSink, type Logger, type MappingChecker } from "@open-project/sync";
import { isNoAccess, readProjectOwner } from "./channels";
import { formatSlack, formatTeams, noticeFor, VERBS } from "./format";
import { ChatSendError, type ChatNotifier } from "./notifier";
import type { ChatPlatform } from "./url-check";

/** Linker reads of a project are cached this long (D31, rule 9). */
export const AUDIENCE_CACHE_MS = 5 * 60_000;

export const CHAT_SINK_PREFIX = "chat:";
const SINK_NAME = /^chat:([a-f0-9]{64})$/;

/** (linker, project) → readable, with an expiry. Shared by every chat sink built from one registerChat. */
export type AudienceCache = Map<string, { readable: boolean; expiresAt: number }>;

export function createAudienceCache(): AudienceCache {
  return new Map();
}

export interface ChatSinkDeps {
  store: Store;
  cipher: { open(s: string): string };
  notifiers: Record<ChatPlatform, ChatNotifier>;
  forUser(githubId: number): Promise<ActingGateways>;
  /** The mapping this sink serves. With it, the sink is named chat:<id>; without it, see chatSink. */
  id?: string;
  now?: () => number;
  log?: Logger;
  fetchFn?: typeof fetch;
  audience?: AudienceCache;
}

const silentLog: Logger = { warn() {}, error() {}, info() {} };
const fallbackCaches = new WeakMap<object, AudienceCache>();

function audienceOf(deps: ChatSinkDeps): AudienceCache {
  if (deps.audience) return deps.audience;
  let c = fallbackCaches.get(deps);
  if (!c) {
    c = createAudienceCache();
    fallbackCaches.set(deps, c);
  }
  return c;
}

/** A linker whose GitHub sign-in can no longer be refreshed reads nothing (the server's ReauthRequired). */
function isReauth(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === "ReauthRequired";
}

/**
 * Records whether the mapping's linker can read its project. Losing access sets titles disabled and an owner
 * notice; regaining it clears both. The failure count is kept. Nothing is written when nothing changes.
 */
async function setAccessFlag(store: Store, id: string, readable: boolean, now: number): Promise<void> {
  const flags = await store.getChannelFlags("chat", id);
  if (!flags) return;
  if (readable) {
    // Access is back: titles return and the pending flag clears. Nothing is written when titles were not off.
    if (flags.titlesDisabled) {
      await store.setChannelFlags({ kind: "chat", id, titlesDisabled: false, failureCount: flags.failureCount, ownerNoticePending: false });
    }
    return;
  }
  // Titles just went off. markChannelTitlesOff sets titles off and the pending flag in one step, and resolves true only for the
  // call that made the change, so only that call tells the linker. A concurrent delivery or check writes no second notice.
  if (!(await store.markChannelTitlesOff("chat", id))) return;
  const channel = await store.getChatChannel(id);
  if (channel) {
    await store.addOwnerNotice({ githubId: channel.linkedBy, kind: "chat-titles-off", subjectId: id, projectNodeId: channel.projectNodeId, now });
  }
}

const flagLostAccess = (store: Store, id: string, now: number) => setAccessFlag(store, id, false, now);

/** Whether the linking person can still read the project. Cached per (person, project) for five minutes. */
export async function linkerCanReadProject(deps: ChatSinkDeps, githubId: number, projectNodeId: string): Promise<boolean> {
  const cache = audienceOf(deps);
  const key = `${githubId}|${projectNodeId}`;
  const now = (deps.now ?? Date.now)();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) return hit.readable;
  let readable: boolean;
  try {
    readable = (await readProjectOwner(await deps.forUser(githubId), projectNodeId)) !== null;
  } catch (err) {
    if (!isReauth(err)) throw err;
    readable = false;
  }
  cache.set(key, { readable, expiresAt: now + AUDIENCE_CACHE_MS });
  return readable;
}

export type DeliveryResult = "sent" | { skipped: string };

/**
 * Delivers one event to one mapping. Resolves with what happened. Throws ChatSendError when the platform
 * could not be reached or refused the message, so the outbox retries this channel only.
 */
export async function deliverToChatChannel(deps: ChatSinkDeps, id: string, event: JobEvent): Promise<DeliveryResult> {
  if (event.subject !== "project_item" || !event.nodeId || !event.projectNodeId) return { skipped: "not a project item" };
  if (!VERBS[event.action]) return { skipped: "action is not announced" };
  const channel = await deps.store.getChatChannel(id);
  if (!channel) return { skipped: "mapping no longer exists" };
  if (channel.projectNodeId !== event.projectNodeId) return { skipped: "mapping is for another project" };

  if (!(await linkerCanReadProject(deps, channel.linkedBy, channel.projectNodeId))) {
    await flagLostAccess(deps.store, id, (deps.now ?? Date.now)());
    return { skipped: "linking person cannot read the project" };
  }

  let gateways: ActingGateways;
  try {
    gateways = await deps.forUser(channel.linkedBy);
  } catch (err) {
    if (!isReauth(err)) throw err;
    await flagLostAccess(deps.store, id, (deps.now ?? Date.now)());
    return { skipped: "linking person must sign in again" };
  }

  let item: Awaited<ReturnType<ActingGateways["projects"]["getItem"]>> | null;
  try {
    item = await gateways.projects.getItem(event.nodeId);
  } catch (err) {
    if (!isNoAccess(err)) throw err;
    item = null;
  }
  if (item && item.project.id !== channel.projectNodeId) return { skipped: "item is not in the mapped project" };

  let visibility: string | null = null;
  const content = item?.content;
  if (content && (content.type === "ISSUE" || content.type === "PULL_REQUEST")) {
    const [owner, name, ...rest] = content.repository.split("/");
    if (owner && name && rest.length === 0) {
      try {
        visibility = (await gateways.repos.getRepo(owner, name)).visibility;
      } catch (err) {
        if (!isNoAccess(err)) throw err;
      }
    }
  }

  const notice = noticeFor({ action: event.action, item, visibility });
  if (!notice) return { skipped: "nothing the channel may see" };

  let webhookUrl: string;
  try {
    webhookUrl = deps.cipher.open(channel.webhookUrlSealed);
  } catch {
    throw new ChatSendError("chat webhook URL cannot be opened");
  }
  const notifier = deps.notifiers[channel.platform];
  if (!notifier) throw new ChatSendError(`no notifier for ${channel.platform}`);
  const message = channel.platform === "slack" ? formatSlack(notice) : formatTeams(notice);
  try {
    await notifier.send(webhookUrl, message, deps.fetchFn);
  } catch (err) {
    // A notifier other than ours could put the URL in its message; only our fixed-text errors pass through.
    if (err instanceof ChatSendError) throw err;
    throw new ChatSendError(`${channel.platform} send failed`);
  }
  return "sent";
}

function logResult(log: Logger, id: string, event: JobEvent, result: DeliveryResult): void {
  if (result !== "sent") log.info?.({ sink: `chat:${id}`, kind: event.kind, reason: result.skipped }, "chat: nothing sent");
}

/** The sink for one mapping, named chat:<id>. */
export function chatChannelSink(deps: ChatSinkDeps, id: string): JobEventSink {
  const log = deps.log ?? silentLog;
  return {
    name: `${CHAT_SINK_PREFIX}${id}`,
    async handle(event: JobEvent) {
      logResult(log, id, event, await deliverToChatChannel(deps, id, event));
    },
  };
}

/**
 * The contract form (DESIGN.md 4.6). With deps.id it is the chat:<id> sink for that mapping. Without an id it
 * is a fan-out sink named "chat" that delivers to every mapping of the event's project, logging each failure
 * instead of throwing, so that a retry does not resend to channels that already received the message. The
 * outbox uses the per-mapping form; the fan-out form exists for callers without a sink resolver.
 */
export function chatSink(deps: ChatSinkDeps): JobEventSink {
  if (deps.id) return chatChannelSink(deps, deps.id);
  const log = deps.log ?? silentLog;
  return {
    name: "chat",
    async handle(event: JobEvent) {
      if (event.subject !== "project_item" || !event.projectNodeId) return;
      const channels = await deps.store.chatChannelsForProject(event.projectNodeId);
      for (const c of channels) {
        try {
          logResult(log, c.id, event, await deliverToChatChannel(deps, c.id, event));
        } catch (err) {
          log.error({ sink: `chat:${c.id}`, kind: event.kind, err: sanitizeError(err) }, "chat: send failed");
        }
      }
    },
  };
}

/** The concrete sink names for an event, for the server's SinkResolver: chat:<id> per mapped channel. */
export async function chatSinkNames(store: Store, event: JobEvent): Promise<string[]> {
  if (event.subject !== "project_item" || !event.projectNodeId) return [];
  return (await store.chatChannelsForProject(event.projectNodeId)).map((c) => `${CHAT_SINK_PREFIX}${c.id}`);
}

/** The id inside a chat:<id> sink name, or null when the name is not a chat sink. */
export function chatSinkId(name: string): string | null {
  return SINK_NAME.exec(name)?.[1] ?? null;
}

/**
 * The reconcile check (DESIGN.md 2.4 item 3): each chat mapping whose linker can no longer read its project
 * is flagged (titles disabled, owner notice pending); a mapping whose linker can read it again is cleared.
 * A mapping whose check fails for another reason is logged and left as it is.
 */
export function chatMappingChecker(deps: Pick<ChatSinkDeps, "store" | "forUser" | "log">): MappingChecker {
  const log = deps.log ?? silentLog;
  return {
    kind: "chat",
    async check(now: number) {
      const mappings = (await deps.store.listAllMappings()).filter((m) => m.kind === "chat" && m.projectNodeId);
      for (const m of mappings) {
        try {
          let readable: boolean;
          try {
            readable = (await readProjectOwner(await deps.forUser(m.linkedBy), m.projectNodeId!)) !== null;
          } catch (err) {
            if (!isReauth(err)) throw err;
            readable = false;
          }
          await setAccessFlag(deps.store, m.id, readable, now);
        } catch (err) {
          log.warn({ sink: `chat:${m.id}`, err: sanitizeError(err) }, "chat: mapping check failed");
        }
      }
    },
  };
}
