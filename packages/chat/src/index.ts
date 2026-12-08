// Slack and Teams: outbound notifiers and channel mapping (DESIGN.md 3.10, 4.6), and inbound commands (D18, ADR 0013):
// Slack slash commands and Teams outgoing webhooks, acting as the GitHub person linked to the chat user.
import type { ActingGateways } from "@open-project/core";
import type { Store } from "@open-project/store";
import { registerMappingChecker, type JobEvent, type JobEventSink, type Logger, type MappingChecker } from "@open-project/sync";
import { ChatChannels, type ChatChannelsDeps } from "./channels";
import type { ChatNotifier } from "./notifier";
import { chatChannelSink, chatMappingChecker, chatSinkId, chatSinkNames, createAudienceCache, type ChatSinkDeps } from "./sink";
import { slackNotifier } from "./slack";
import { teamsNotifier } from "./teams";
import type { ChatPlatform } from "./url-check";

export * from "./notifier";
export * from "./url-check";
export * from "./signature";
export * from "./teams-signature";
export * from "./inbound";
export * from "./slack-actions";
export * from "./format";
export * from "./channels";
export * from "./sink";
export { slackNotifier, slackBody } from "./slack";
export { teamsNotifier, teamsBody, ADAPTIVE_CARD_VERSION } from "./teams";

export interface ChatRuntimeDeps {
  store: Store;
  cipher: { seal(s: string): string; open(s: string): string };
  /** Acts as a person: the caller for mapping routes, the linker for sends (ADR 0003, D9). */
  forUser(githubId: number): Promise<ActingGateways>;
  now?: () => number;
  log?: Logger;
  fetchFn?: typeof fetch;
  installationIdForOwner?(owner: string): Promise<number | null>;
  canWriteProject?: ChatChannelsDeps["canWriteProject"];
  notifiers?: Partial<Record<ChatPlatform, ChatNotifier>>;
  /** Default true. Tests pass false to keep the worker registry clean. */
  registerChecker?: boolean;
}

/** What main.ts and the chat routes use. */
export interface ChatRuntime {
  channels: ChatChannels;
  /** Seals and opens Teams security tokens for the inbound routes (D18), as webhook URLs are sealed. */
  cipher: { seal(s: string): string; open(s: string): string };
  checker: MappingChecker;
  /** The sink for a concrete outbox sink name (chat:<id>), or null for any other name. */
  sinkFor(name: string): JobEventSink | null;
  /** chat:<id> for each mapping of the event's project, for the server's SinkResolver. */
  sinkNames(event: JobEvent): Promise<string[]>;
}

let current: ChatRuntime | null = null;

/**
 * Called once by main.ts (DESIGN.md 10.4, 10.5). Builds the chat runtime, registers the chat mapping checker
 * with the worker's reconcile task, and makes the runtime available to the chat routes.
 */
export function registerChat(deps: ChatRuntimeDeps): ChatRuntime {
  const now = deps.now ?? Date.now;
  const notifiers: Record<ChatPlatform, ChatNotifier> = {
    slack: deps.notifiers?.slack ?? slackNotifier,
    teams: deps.notifiers?.teams ?? teamsNotifier,
  };
  const sinkDeps: ChatSinkDeps = {
    store: deps.store,
    cipher: deps.cipher,
    notifiers,
    forUser: deps.forUser,
    now,
    log: deps.log,
    fetchFn: deps.fetchFn,
    audience: createAudienceCache(),
  };
  const channels = new ChatChannels({
    store: deps.store,
    cipher: deps.cipher,
    forUser: deps.forUser,
    now,
    installationIdForOwner: deps.installationIdForOwner,
    canWriteProject: deps.canWriteProject,
  });
  const checker = chatMappingChecker({ store: deps.store, forUser: deps.forUser, log: deps.log });
  if (deps.registerChecker !== false) registerMappingChecker(checker);
  const runtime: ChatRuntime = {
    channels,
    cipher: deps.cipher,
    checker,
    sinkFor(name) {
      const id = chatSinkId(name);
      return id ? chatChannelSink(sinkDeps, id) : null;
    },
    sinkNames: (event) => chatSinkNames(deps.store, event),
  };
  current = runtime;
  return runtime;
}

/** The runtime registerChat built, or null before it ran. */
export function registeredChat(): ChatRuntime | null {
  return current;
}

/** Test helper: forgets the registered runtime. Not called by the server. */
export function resetChatRegistry(): void {
  current = null;
}
