// Expands sinksFor's base names into concrete job sinks (DESIGN.md 2.1, 2.11, 3.2 and 6.1).
// One job per Discord channel and per chat mapping, so a retry resends only the failing channel
// (R, critic 3 item 21). "workflow" is added when an enabled automation rule matches the event.
import type { Store } from "@open-project/store";
import type { JobEvent, Logger, SinkResolver } from "@open-project/sync";

/** Subjects whose Discord jobs go to channels mapped to the repository, not the project (DESIGN.md 3.9, D30). */
const REPO_DISCORD_SUBJECTS = new Set(["pull_request", "check_run", "check_suite"]);
/** Subjects a workflow rule can trigger on (DESIGN.md 3.11: pull_request.opened, pull_request.merged, issue.closed). */
const WORKFLOW_SUBJECTS = new Set(["pull_request", "issue"]);

export interface SinkResolverOptions {
  store: Pick<Store, "channelsForProject" | "channelsForRepo" | "chatChannelsForProject">;
  /** Discord jobs are written only when a Discord sink exists (DISCORD_TOKEN is set). */
  discord: boolean;
  /** Chat jobs are written only when the chat sink is available. */
  chat: boolean;
  /**
   * Does an enabled rule match the event? Supplied by the automation package (selectWorkflow, which reads
   * rulesForOwner and applies matchTrigger). Without it no workflow job is written, so nothing waits for a
   * workflow task that is not running.
   */
  selectWorkflow?: (event: JobEvent) => Promise<boolean>;
  /**
   * The tracker's per-link sinks for an event (ADR 0012). Without it no tracker job is written. A failing lookup fails the
   * resolve, so the webhook fails and GitHub sends it again (D-resolver: fail closed, never a silent drop).
   */
  tracker?: { sinkNames(event: JobEvent): Promise<string[]> };
  /** Personal push notifications (ADR 0015): one "push:<id>" job per person who wants this one. Without it, none. */
  push?: { sinkNames(event: JobEvent): Promise<string[]> };
  log?: Logger;
}

export function createSinkResolver(o: SinkResolverOptions): SinkResolver {
  const log = o.log ?? console;
  return {
    async resolve(event: JobEvent, base: string[]): Promise<string[]> {
      const out: string[] = [];
      if (base.includes("live-feed")) out.push("live-feed");

      if (o.discord && base.includes("discord")) {
        if (event.subject === "project_item" && event.projectNodeId) {
          for (const c of await o.store.channelsForProject(event.projectNodeId)) out.push(`discord:${c.channelId}`);
        } else if (REPO_DISCORD_SUBJECTS.has(event.subject) && event.repositoryNodeId) {
          for (const c of await o.store.channelsForRepo(event.repositoryNodeId)) out.push(`discord:${c.channelId}`);
        }
      }

      if (o.chat && base.includes("chat") && event.subject === "project_item" && event.projectNodeId) {
        for (const c of await o.store.chatChannelsForProject(event.projectNodeId)) out.push(`chat:${c.id}`);
      }

      // Not caught: a failed lookup must not drop the tracker job silently. The error propagates, the webhook fails, and
      // GitHub redelivers it (D-resolver).
      if (o.tracker && base.includes("tracker")) out.push(...(await o.tracker.sinkNames(event)));

      // A failed lookup fails the resolve too: the webhook is sent again rather than a notification lost.
      if (o.push && base.includes("push")) out.push(...(await o.push.sinkNames(event)));

      if (o.selectWorkflow && WORKFLOW_SUBJECTS.has(event.subject) && event.owner) {
        let matched = false;
        try {
          matched = await o.selectWorkflow(event);
        } catch (err) {
          // A broken rule must not stop the delivery: the other jobs are still written.
          log.warn({ kind: event.kind, err: err instanceof Error ? err.name : "Error" }, "workflow rule selection failed; no workflow job written");
        }
        if (matched) out.push("workflow");
      }

      return [...new Set(out)];
    },
  };
}
