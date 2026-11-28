import type { DomainEvent, EventSink } from "@open-project/sync";

export interface FeedMessage {
  kind: string;
  /** The changed node (project item, issue, PR, discussion). */
  nodeId: string | null;
  /** Present for project item events. */
  projectNodeId: string | null;
}

interface Subscriber {
  projectId: string;
  owner: string;
  write(msg: FeedMessage): void;
}

/**
 * Server-sent invalidations for the web app. A subscriber watches one project it has already
 * proven it can read. It gets that project's item events, plus bare node ids for other events
 * under the same owner, so it can refetch cards whose issue or PR changed. Titles, bodies and
 * repo names never go out on the feed; clients re-read through GitHub as themselves (ADR 0004).
 */
export class LiveFeed implements EventSink {
  readonly name = "live-feed";
  private subs = new Set<Subscriber>();

  subscribe(projectId: string, owner: string, write: (msg: FeedMessage) => void): () => void {
    const sub = { projectId, owner: owner.toLowerCase(), write };
    this.subs.add(sub);
    return () => this.subs.delete(sub);
  }

  get size() {
    return this.subs.size;
  }

  handle(e: DomainEvent) {
    const owner = e.owner?.toLowerCase();
    for (const s of this.subs) {
      if (e.subject === "project_item") {
        if (e.projectNodeId === s.projectId) s.write({ kind: e.kind, nodeId: e.nodeId, projectNodeId: e.projectNodeId });
      } else if (owner && owner === s.owner) {
        s.write({ kind: e.kind, nodeId: e.nodeId, projectNodeId: null });
      }
    }
  }
}
