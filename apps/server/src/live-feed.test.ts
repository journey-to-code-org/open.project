import type { JobEvent } from "@open-project/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveFeed, type FeedAccess, type FeedMessage } from "./live-feed";

const base: JobEvent = {
  deliveryId: "d",
  kind: "x",
  subject: "issue",
  action: "edited",
  installationId: 1,
  owner: "o",
  nodeId: null,
  projectNodeId: null,
  contentNodeId: null,
  repositoryNodeId: null,
  headSha: null,
};
const ev = (p: Partial<JobEvent>): JobEvent => ({ ...base, ...p });

function access(over: Partial<FeedAccess> = {}): FeedAccess {
  return {
    viewerCanRead: vi.fn(async () => true),
    contentReadable: vi.fn(async () => true),
    projectReadable: vi.fn(async () => true),
    ...over,
  };
}

function sub(feed: LiveFeed, githubId: number, scope: Parameters<LiveFeed["subscribe"]>[0]["scope"]) {
  const got: FeedMessage[] = [];
  const end = vi.fn();
  feed.subscribe({ githubId, scope, write: (m) => got.push(m), end });
  return { got, end };
}

describe("LiveFeed: project subscribers", () => {
  it("get project item invalidations with no node id, and only for their project", async () => {
    const feed = new LiveFeed({ access: access() });
    const { got } = sub(feed, 1, { kind: "project", projectNodeId: "P1" });
    await feed.handle(ev({ subject: "project_item", kind: "project_item.edited", projectNodeId: "P1", contentNodeId: "C1", nodeId: "PVTI_1" }));
    await feed.handle(ev({ subject: "project_item", kind: "project_item.edited", projectNodeId: "P2", contentNodeId: "C2" }));
    expect(got).toEqual([{ kind: "project_item.edited", projectNodeId: "P1" }]);
    expect(JSON.stringify(got)).not.toContain("PVTI_1");
  });

  it("does not deliver a project item whose content the user cannot read", async () => {
    const feed = new LiveFeed({ access: access({ contentReadable: vi.fn(async () => false) }) });
    const { got } = sub(feed, 1, { kind: "project", projectNodeId: "P1" });
    await feed.handle(ev({ subject: "project_item", kind: "project_item.created", projectNodeId: "P1", contentNodeId: "C-private" }));
    expect(got).toEqual([]);
  });

  it("drops an item with no content node rather than guess", async () => {
    const check = vi.fn(async () => true);
    const feed = new LiveFeed({ access: access({ contentReadable: check }) });
    const { got } = sub(feed, 1, { kind: "project", projectNodeId: "P1" });
    await feed.handle(ev({ subject: "project_item", kind: "project_item.deleted", projectNodeId: "P1", contentNodeId: null }));
    expect(got).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it("never receives issue or pull request events (boards poll instead, D32)", async () => {
    const feed = new LiveFeed({ access: access() });
    const { got } = sub(feed, 1, { kind: "project", projectNodeId: "P1" });
    await feed.handle(ev({ subject: "issue", kind: "issue.edited", repositoryNodeId: "R1", nodeId: "I1" }));
    await feed.handle(ev({ subject: "pull_request", kind: "pull_request.opened", repositoryNodeId: "R1", nodeId: "PR1" }));
    expect(got).toEqual([]);
  });

  it("never receives repository events, even for a repository they can read", async () => {
    const viewerCanRead = vi.fn(async () => true);
    const feed = new LiveFeed({ access: access({ viewerCanRead }) });
    const { got } = sub(feed, 1, { kind: "project", projectNodeId: "P1" });
    await feed.handle(ev({ subject: "check_run", kind: "check_run.completed", repositoryNodeId: "R1", nodeId: "CR1" }));
    expect(got).toEqual([]);
  });

  it("receives a reconcile invalidation from reconcileAll, without a node id", () => {
    const feed = new LiveFeed({ access: access() });
    const board = sub(feed, 1, { kind: "project", projectNodeId: "P1" });
    const repo = sub(feed, 1, { kind: "repo", repositoryNodeId: "R1" });
    feed.reconcileAll();
    expect(board.got).toEqual([{ kind: "reconcile", projectNodeId: "P1" }]);
    expect(repo.got).toEqual([]);
  });
});

describe("LiveFeed: repository subscribers", () => {
  it("get repository events with the node id only while the user can read the repository", async () => {
    const viewerCanRead = vi.fn(async (_id: number, repo: string) => repo === "R1");
    const feed = new LiveFeed({ access: access({ viewerCanRead }) });
    const mine = sub(feed, 1, { kind: "repo", repositoryNodeId: "R1" });
    const other = sub(feed, 1, { kind: "repo", repositoryNodeId: "R2" });
    await feed.handle(ev({ subject: "pull_request", kind: "pull_request.opened", repositoryNodeId: "R1", nodeId: "PR1" }));
    expect(mine.got).toEqual([{ kind: "pull_request.opened", repositoryNodeId: "R1", nodeId: "PR1" }]);
    expect(other.got).toEqual([]);
  });

  it("gets nothing for a repository the user cannot read (a null node is no access)", async () => {
    const feed = new LiveFeed({ access: access({ viewerCanRead: vi.fn(async () => false) }) });
    const { got } = sub(feed, 2, { kind: "repo", repositoryNodeId: "R-private" });
    await feed.handle(ev({ subject: "issue", kind: "issue.opened", repositoryNodeId: "R-private", nodeId: "I9" }));
    expect(got).toEqual([]);
  });

  it("a failed access check drops that event and keeps the stream open", async () => {
    const feed = new LiveFeed({ access: access({ viewerCanRead: vi.fn(async () => { throw new Error("boom"); }) }) });
    const { got, end } = sub(feed, 1, { kind: "repo", repositoryNodeId: "R1" });
    await feed.handle(ev({ subject: "issue", kind: "issue.opened", repositoryNodeId: "R1", nodeId: "I1" }));
    expect(got).toEqual([]);
    expect(end).not.toHaveBeenCalled();
    expect(feed.size).toBe(1);
  });
});

describe("LiveFeed: lifetime", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("closes a stream whose periodic re-check fails", async () => {
    let allowed = true;
    const projectReadable = vi.fn(async () => allowed);
    const feed = new LiveFeed({ access: access({ projectReadable }) });
    const { end } = sub(feed, 1, { kind: "project", projectNodeId: "P1" });

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(projectReadable).toHaveBeenCalledWith(1, "P1");
    expect(end).not.toHaveBeenCalled();

    allowed = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(end).toHaveBeenCalledOnce();
    expect(feed.size).toBe(0);
  });

  it("closes a repository stream whose re-check throws", async () => {
    const feed = new LiveFeed({ access: access({ viewerCanRead: vi.fn(async () => { throw new Error("gone"); }) }) });
    const { end } = sub(feed, 1, { kind: "repo", repositoryNodeId: "R1" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(end).toHaveBeenCalledOnce();
  });

  it("closeUser ends that user's streams only", () => {
    const feed = new LiveFeed({ access: access() });
    const mine = sub(feed, 1, { kind: "project", projectNodeId: "P1" });
    const mineRepo = sub(feed, 1, { kind: "repo", repositoryNodeId: "R1" });
    const theirs = sub(feed, 2, { kind: "project", projectNodeId: "P1" });
    feed.closeUser(1);
    expect(mine.end).toHaveBeenCalledOnce();
    expect(mineRepo.end).toHaveBeenCalledOnce();
    expect(theirs.end).not.toHaveBeenCalled();
    expect(feed.size).toBe(1);
  });

  it("closeAll ends every stream once, and an unsubscribe after that is harmless", () => {
    const feed = new LiveFeed({ access: access() });
    const one = feed.subscribe({ githubId: 1, scope: { kind: "repo", repositoryNodeId: "R1" }, write: () => {}, end: vi.fn() });
    const end = vi.fn();
    feed.subscribe({ githubId: 2, scope: { kind: "repo", repositoryNodeId: "R1" }, write: () => {}, end });
    feed.closeAll();
    one();
    expect(end).toHaveBeenCalledOnce();
    expect(feed.size).toBe(0);
  });

  it("closes a stream whose write throws", async () => {
    const feed = new LiveFeed({ access: access() });
    const end = vi.fn();
    feed.subscribe({
      githubId: 1,
      scope: { kind: "project", projectNodeId: "P1" },
      write: () => {
        throw new Error("socket closed");
      },
      end,
    });
    await feed.handle(ev({ subject: "project_item", kind: "project_item.edited", projectNodeId: "P1", contentNodeId: "C1" }));
    expect(end).toHaveBeenCalledOnce();
  });

  it("an unsubscribe from the client side stops delivery without calling end", async () => {
    const feed = new LiveFeed({ access: access() });
    const write = vi.fn();
    const end = vi.fn();
    const unsubscribe = feed.subscribe({ githubId: 1, scope: { kind: "project", projectNodeId: "P1" }, write, end });
    unsubscribe();
    await feed.handle(ev({ subject: "project_item", kind: "project_item.edited", projectNodeId: "P1", contentNodeId: "C1" }));
    expect(write).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expect(feed.size).toBe(0);
  });
});
