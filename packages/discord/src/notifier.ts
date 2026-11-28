import type { ProjectGateway } from "@open-project/core";
import type { Store } from "@open-project/store";
import type { DomainEvent, EventSink } from "@open-project/sync";
import { describeItem } from "./handlers";

export interface NotifierDeps {
  store: Store;
  gatewayForInstallation(installationId: number): Promise<ProjectGateway>;
  send(channelId: string, content: string): Promise<void>;
}

const VERBS: Record<string, string> = {
  created: "added",
  edited: "updated",
  converted: "promoted to an issue",
  archived: "archived",
  restored: "restored",
  deleted: "removed",
  reordered: "moved",
};

/**
 * Posts project-item changes to every Discord channel that tracks the project.
 * Read-only toward GitHub: it fetches the item to describe it and never writes back (ADR 0004).
 */
export function discordNotifier(deps: NotifierDeps): EventSink {
  return {
    name: "discord",
    async handle(event: DomainEvent) {
      if (event.subject !== "project_item" || !event.projectNodeId || !event.nodeId) return;
      const channels = await deps.store.channelsForProject(event.projectNodeId);
      if (!channels.length || event.installationId === null) return;

      const who = event.actor ? `**${event.actor.login}**` : "Someone";
      const verb = VERBS[event.action] ?? event.action;
      let line: string;
      if (event.action === "deleted") {
        line = `${who} removed an item from the project.`;
      } else {
        const gw = await deps.gatewayForInstallation(event.installationId);
        const item = await gw.getItem(event.nodeId);
        const status = event.action === "edited" && item.status ? ` → **${item.status.name}**` : "";
        line = `${who} ${verb} ${describeItem(item)}${status}`;
      }
      await Promise.allSettled(channels.map((c) => deps.send(c.channelId, line)));
    },
  };
}
