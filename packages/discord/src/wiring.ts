// registerDiscord (DESIGN.md 2.9, 10.5): main.ts calls it once the bot is connected. It registers the
// 30-second "discord-schedules" task and the Discord mapping checker with the worker, and returns the per-channel
// sinks ("discord:<channelId>", JobEventSink) and the sink names an event fans out to.
import { NotFoundError, type ActingGateways, type RepoGateConfig } from "@open-project/core";
import type { Store } from "@open-project/store";
import {
  registerMappingChecker as defaultRegisterChecker,
  registerTask as defaultRegisterTask,
  sanitizeError,
  type JobEvent,
  type JobEventSink,
  type Logger,
  type MappingChecker,
  type WorkerTask,
} from "@open-project/sync";
import { isReauth } from "./common";
import type { ActionRow } from "./interactions";
import { discordChannelSink, discordSinkNames, type NotifierDeps } from "./notifier";
import { schedulesTask } from "./schedules";

export interface RegisterDiscordDeps {
  store: Store;
  /** Acts as one person: the mapping's linker for notices, the schedule's creator for standups (D9, D22). */
  forUser(githubId: number): Promise<ActingGateways>;
  /** The bot's send (startDiscordBot). allowed_mentions parses nothing. */
  send(channelId: string, content: string, components?: ActionRow[]): Promise<void>;
  log: Logger;
  now?: () => number;
  repoGates?: RepoGateConfig[];
  /** The worker registry. Defaults to @open-project/sync's; tests pass their own. */
  registerTask?: (t: WorkerTask) => void;
  registerMappingChecker?: (c: MappingChecker) => void;
}

export interface DiscordRuntime {
  /** The sink for an outbox job name, or null when the name is not a Discord channel sink. */
  sinkFor(name: string): JobEventSink | null;
  /** The discord:<channelId> names an event should be queued for (for the server's SinkResolver). */
  sinkNames(event: JobEvent): Promise<string[]>;
  task: WorkerTask;
  checker: MappingChecker;
}

const SINK_PREFIX = "discord:";
/** Discord channel ids are snowflakes; test ids are short words. Anything else is not a Discord sink. */
const CHANNEL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Re-checks each Discord project mapping during reconcile (DESIGN.md 2.4 item 3), with the chat rule (chat's
 * setAccessFlag). When the linking person can no longer read the project, or must sign in again, titles go off and
 * they get one owner notice. A mapping whose titles are already off gets nothing, so a notice they dismissed stays
 * dismissed. When they can read the project again, titles return and the pending flag clears. The failure count is
 * kept. A check that fails for another reason, or a store error while writing, is logged and the mapping is left as it is;
 * the other mappings are still checked. The notifier re-checks on
 * every send as well, so no output leaks in between.
 */
export function discordMappingChecker(deps: { store: Store; forUser(githubId: number): Promise<ActingGateways>; log: Logger }): MappingChecker {
  return {
    kind: "discord",
    async check(now: number) {
      for (const m of await deps.store.listAllMappings()) {
        if (m.kind !== "discord" || !m.projectNodeId) continue;
        // Each mapping is isolated (F8-isolate): a failure on one is logged by its error name, and the pass goes on.
        try {
          let readable = true;
          try {
            await (await deps.forUser(m.linkedBy)).projects.getProjectOwner(m.projectNodeId);
          } catch (err) {
            if (!(err instanceof NotFoundError) && !isReauth(err)) throw err;
            readable = false;
          }
          const flags = await deps.store.getChannelFlags("discord", m.id);
          if (!flags) continue;
          if (readable) {
            // Access is back: titles return and the pending flag clears. Nothing is written when titles were not off.
            if (flags.titlesDisabled) {
              await deps.store.setChannelFlags({ kind: "discord", id: m.id, titlesDisabled: false, failureCount: flags.failureCount, ownerNoticePending: false });
            }
            continue;
          }
          // Titles are already off: nothing is written, so a notice the person dismissed does not come back.
          if (flags.titlesDisabled) continue;
          // Titles just went off. markChannelTitlesOff sets titles off and the pending flag in one step, and resolves true for the
          // one call that made the change, so only that call tells the linker. A second check running at once writes no notice.
          if (!(await deps.store.markChannelTitlesOff("discord", m.id))) continue;
          // The notice is written only after that transition succeeded, so a failed flags write cannot repeat it. The cost: if this
          // notice write itself fails, titles are already off, so the next reconcile writes no notice and it is not retried.
          await deps.store.addOwnerNotice({ githubId: m.linkedBy, kind: "discord-titles-off", subjectId: m.id, projectNodeId: m.projectNodeId, now });
          deps.log.warn({ channelId: m.id }, "discord mapping flagged: the linking person cannot read the project");
        } catch (err) {
          // The mapping is left as it was, and the next reconcile checks it again.
          deps.log.warn({ channelId: m.id, err: sanitizeError(err) }, "discord mapping check failed; will retry next reconcile");
        }
      }
    },
  };
}

export function registerDiscord(deps: RegisterDiscordDeps): DiscordRuntime {
  const now = deps.now ?? Date.now;
  const notifier: NotifierDeps = { store: deps.store, forUser: deps.forUser, send: deps.send, log: deps.log, now, repoGates: deps.repoGates };
  const task = schedulesTask({ store: deps.store, forUser: deps.forUser, send: (channelId, content) => deps.send(channelId, content), log: deps.log });
  const checker = discordMappingChecker({ store: deps.store, forUser: deps.forUser, log: deps.log });
  (deps.registerTask ?? defaultRegisterTask)(task);
  (deps.registerMappingChecker ?? defaultRegisterChecker)(checker);

  const sinks = new Map<string, JobEventSink>();
  return {
    sinkFor(name) {
      if (!name.startsWith(SINK_PREFIX)) return null;
      const channelId = name.slice(SINK_PREFIX.length);
      if (!CHANNEL_ID.test(channelId)) return null;
      let sink = sinks.get(channelId);
      if (!sink) {
        sink = discordChannelSink(notifier, channelId);
        sinks.set(channelId, sink);
      }
      return sink;
    },
    sinkNames: (event) => discordSinkNames(deps.store, event),
    task,
    checker,
  };
}
