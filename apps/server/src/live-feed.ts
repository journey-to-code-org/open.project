import type { JobEvent, JobEventSink, Logger } from "@open-project/sync";

/**
 * What goes out on a stream (DESIGN.md 2.3). Project item invalidations carry no node id. Repository
 * events carry the repository and node id. Titles, bodies, URLs and repository names never go out;
 * clients re-read through GitHub as themselves (ADR 0004).
 */
export interface FeedMessage {
  kind: string;
  projectNodeId?: string;
  repositoryNodeId?: string;
  nodeId?: string | null;
}

export type FeedScope = { kind: "project"; projectNodeId: string } | { kind: "repo"; repositoryNodeId: string };

/** The access questions the feed asks, answered by the user's own token (GitHub.ts, cached 5 minutes). */
export interface FeedAccess {
  viewerCanRead(githubId: number, repositoryNodeId: string): Promise<boolean>;
  contentReadable(githubId: number, contentNodeId: string): Promise<boolean>;
  projectReadable(githubId: number, projectNodeId: string): Promise<boolean>;
}

export interface FeedSubscriber {
  githubId: number;
  scope: FeedScope;
  write(msg: FeedMessage): void;
  /** Called once when the server closes the stream (logout, failed re-check, shutdown). */
  end(): void;
}

export interface LiveFeedOptions {
  access: FeedAccess;
  log?: Logger;
  /** How often each stream re-checks its access (DESIGN.md 2.3). Default 5 minutes. */
  recheckMs?: number;
}

const RECHECK_MS = 5 * 60_000;

interface Sub extends FeedSubscriber {
  closed: boolean;
  timer: ReturnType<typeof setInterval>;
}

/**
 * Server-sent invalidations for the web app, scoped per subscriber (DESIGN.md 2.3, rules 1 and 2).
 *
 * - A project subscriber gets project item invalidations as {kind, projectNodeId}, only when the
 *   content behind the item is readable as that subscriber. Issue and PR events are not forwarded
 *   (boards poll instead, D32).
 * - A repository subscriber gets {kind, repositoryNodeId, nodeId} only while it can read the repository.
 * - Every stream re-checks its access on a timer. A failed re-check closes the stream. closeUser ends
 *   every stream of a user at logout.
 */
export class LiveFeed implements JobEventSink {
  readonly name = "live-feed";
  private readonly subs = new Set<Sub>();
  private readonly access: FeedAccess;
  private readonly log: Logger;
  private readonly recheckMs: number;

  constructor(opts: LiveFeedOptions) {
    this.access = opts.access;
    this.log = opts.log ?? console;
    this.recheckMs = opts.recheckMs ?? RECHECK_MS;
  }

  /** Registers a stream. Returns an unsubscribe for when the client goes away (no end() call). */
  subscribe(sub: FeedSubscriber): () => void {
    const entry = { ...sub, closed: false } as Sub;
    entry.timer = setInterval(() => void this.recheck(entry), this.recheckMs);
    (entry.timer as { unref?: () => void }).unref?.();
    this.subs.add(entry);
    return () => {
      if (entry.closed) return;
      entry.closed = true;
      clearInterval(entry.timer);
      this.subs.delete(entry);
    };
  }

  get size() {
    return this.subs.size;
  }

  /** Ends every stream of one user (logout, DESIGN.md 5.9). */
  closeUser(githubId: number): void {
    for (const s of [...this.subs]) if (s.githubId === githubId) this.close(s);
  }

  /** Ends every stream. Called on shutdown before the server closes (DESIGN.md 2.9). */
  closeAll(): void {
    for (const s of [...this.subs]) this.close(s);
  }

  /** Reconcile (DESIGN.md 2.4): open boards re-read from GitHub, which corrects missed changes. */
  reconcileAll(): void {
    for (const s of [...this.subs]) {
      if (s.scope.kind === "project") this.send(s, { kind: "reconcile", projectNodeId: s.scope.projectNodeId });
    }
  }

  async handle(e: JobEvent): Promise<void> {
    await Promise.all([...this.subs].map((s) => this.deliver(s, e)));
  }

  private async deliver(s: Sub, e: JobEvent): Promise<void> {
    try {
      if (s.scope.kind === "project") {
        if (e.subject === "project_item" && e.projectNodeId === s.scope.projectNodeId) {
          if (!e.contentNodeId) return;
          if (!(await this.access.contentReadable(s.githubId, e.contentNodeId))) return;
          this.send(s, { kind: e.kind, projectNodeId: s.scope.projectNodeId });
        } else if (e.subject === "projects_v2" && e.nodeId === s.scope.projectNodeId) {
          this.send(s, { kind: e.kind, projectNodeId: s.scope.projectNodeId });
        }
        return;
      }
      if (!e.repositoryNodeId || e.repositoryNodeId !== s.scope.repositoryNodeId) return;
      if (!(await this.access.viewerCanRead(s.githubId, e.repositoryNodeId))) return;
      this.send(s, { kind: e.kind, repositoryNodeId: e.repositoryNodeId, nodeId: e.nodeId });
    } catch (err) {
      // A failed check for one event drops that event: the stream stays open, nothing unreadable goes out.
      this.log.warn({ err, kind: e.kind }, "live feed check failed; event dropped");
    }
  }

  private async recheck(s: Sub): Promise<void> {
    let ok = false;
    try {
      ok =
        s.scope.kind === "project"
          ? await this.access.projectReadable(s.githubId, s.scope.projectNodeId)
          : await this.access.viewerCanRead(s.githubId, s.scope.repositoryNodeId);
    } catch (err) {
      this.log.warn({ err }, "live feed re-check failed; closing stream");
    }
    if (!ok) this.close(s);
  }

  private send(s: Sub, msg: FeedMessage): void {
    if (s.closed) return;
    try {
      s.write(msg);
    } catch (err) {
      this.log.warn({ err }, "live feed write failed; closing stream");
      this.close(s);
    }
  }

  private close(s: Sub): void {
    if (s.closed) return;
    s.closed = true;
    clearInterval(s.timer);
    this.subs.delete(s);
    try {
      s.end();
    } catch {
      // The socket is already gone.
    }
  }
}
