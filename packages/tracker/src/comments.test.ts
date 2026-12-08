import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { bodyForGitHub, deliverCommentToTracker, FROM_TRACKER_MARKER, handleTicketComment, textForTracker } from "./comments";
import { inboundFromJob } from "./inbound";
import { parseJiraWebhook } from "./jira/webhook";
import { trackerLinkId } from "./link";
import { parseLinearWebhook } from "./linear/webhook";
import { routeKeyOf } from "./routes";
import { TrackerError, type ExternalComment, type InboundEvent, type TrackerAdapter, type TrackerDeps, type TrackerLink, type TrackerRoute } from "./types";

const NOW = 1_800_000_000_000;
const ROUTE: TrackerRoute = {
  provider: "jira",
  project: "PHQ",
  kind: "issue",
  repository: "acme/widgets",
  githubProject: null,
  initialStatus: null,
  discussionCategory: null,
  requireLabel: null,
  issueTypes: null,
  allowPublic: false,
  syncStatus: false,
  syncComments: true,
};

function link(over: Partial<TrackerLink> = {}): TrackerLink {
  return {
    id: trackerLinkId("jira", "10001"),
    provider: "jira",
    externalId: "10001",
    externalKey: "PHQ-12",
    externalUrl: "https://acme.atlassian.net/browse/PHQ-12",
    githubKind: "issue",
    owner: "acme",
    repository: "acme/widgets",
    contentNodeId: "I_1",
    itemNodeId: null,
    projectNodeId: null,
    syncStatus: false,
    createdBy: 42,
    createdAt: NOW,
    routeKey: routeKeyOf(ROUTE),
    ...over,
  };
}

function adapter(over: { comment?: ExternalComment | null; failPost?: boolean } = {}) {
  const posted: { id: string; text: string }[] = [];
  const a: TrackerAdapter = {
    provider: "jira",
    canRead: true,
    verifyWebhook: () => true,
    parseWebhook: () => null,
    getTicket: async () => null,
    moveToCategory: async () => "unchanged",
    comment: async (id, text) => {
      if (over.failPost) throw new TrackerError("refused", 503);
      posted.push({ id, text });
    },
    getComment: async () => (over.comment === undefined ? { id: "c9", text: "Customer confirmed the fix.", authorId: "jira-ada" } : over.comment),
    addRemoteLink: async () => {},
    selfAccountId: async () => "jira-bot",
  };
  return { a, posted };
}

async function setup(o: { route?: Partial<TrackerRoute>; link?: Partial<TrackerLink>; githubComment?: { body: string; url: string } | null; visibility?: string; linkAuthor?: boolean } = {}) {
  const store = new MemoryStore();
  for (const id of [42, 77]) await store.upsertUser({ githubId: id, login: `u${id}`, tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  const l = link(o.link);
  await store.createTrackerLink(l);
  if (o.linkAuthor !== false) await store.setTrackerAccount({ provider: "jira", externalAccountId: "jira-ada", githubId: 77, linkedAt: NOW });
  const addComment = vi.fn(async () => ({ id: "IC_new", author: "u77", body: "x", createdAt: "", url: null }));
  const discussionComment = vi.fn(async () => ({ id: "DC_new", author: "u77", body: "x", createdAt: "", url: null }));
  const read = vi.fn(async () => (o.githubComment === undefined ? { body: "Shipped in 2.1.", url: "https://github.com/acme/widgets/issues/7#issuecomment-1" } : o.githubComment));
  const forUser = vi.fn(async (_id: number) =>
    createFakeGateways({
      comments: { get: read },
      issues: { addComment } as never,
      discussions: { comment: discussionComment } as never,
      repos: { getRepo: async () => ({ visibility: o.visibility ?? "PRIVATE" }) } as never,
    }),
  );
  const deps: TrackerDeps = { store, forUser, adapters: {}, routes: [{ ...ROUTE, ...o.route }], repoGates: [], publicUrl: "https://op.example", linking: {} };
  return { store, deps, link: l, addComment, discussionComment, read, forUser };
}

const commentEvent = (over: Partial<JobEvent> = {}): JobEvent => ({
  deliveryId: "d1",
  kind: "issue_comment.created",
  subject: "issue_comment",
  action: "created",
  installationId: 1,
  owner: "acme",
  nodeId: "IC_1",
  projectNodeId: null,
  contentNodeId: "I_1",
  repositoryNodeId: "R_1",
  headSha: null,
  ...over,
});

const ticketComment = (over: Partial<InboundEvent> = {}): InboundEvent => ({ provider: "jira", kind: "commented", externalId: "10001", commentId: "c9", actorId: "jira-ada", eventKey: "k1", ...over });

describe("GitHub comment to the ticket", () => {
  it("reads the comment as the link's creator and posts it to the ticket once", async () => {
    const t = await setup();
    const { a, posted } = adapter();
    expect(await deliverCommentToTracker(t.deps, t.link, commentEvent(), a)).toBe("sent");
    expect(t.forUser).toHaveBeenCalledWith(42);
    expect(posted).toEqual([{ id: "10001", text: "Comment on GitHub: https://github.com/acme/widgets/issues/7#issuecomment-1\n\nShipped in 2.1." }]);
    expect(await deliverCommentToTracker(t.deps, t.link, commentEvent(), a)).toEqual({ skipped: "already copied" });
    expect(posted).toHaveLength(1);
  });

  it("does nothing on a route without syncComments, for edits, or for a comment that came from the ticket", async () => {
    const off = await setup({ route: { syncComments: false } });
    expect(await deliverCommentToTracker(off.deps, off.link, commentEvent(), adapter().a)).toEqual({ skipped: "route does not sync comments" });
    const t = await setup({ githubComment: { body: `Hi\n\n<sub>From PHQ-12</sub>\n${FROM_TRACKER_MARKER}`, url: "u" } });
    expect(await deliverCommentToTracker(t.deps, t.link, commentEvent(), adapter().a)).toEqual({ skipped: "came from the tracker" });
    expect(await deliverCommentToTracker(t.deps, t.link, commentEvent({ action: "edited", kind: "issue_comment.edited" }), adapter().a)).toEqual({ skipped: "not a new comment" });
  });

  it("gives the claim back when the tracker refuses, so the retry posts it", async () => {
    const t = await setup();
    await expect(deliverCommentToTracker(t.deps, t.link, commentEvent(), adapter({ failPost: true }).a)).rejects.toThrow("refused");
    const { a, posted } = adapter();
    expect(await deliverCommentToTracker(t.deps, t.link, commentEvent(), a)).toBe("sent");
    expect(posted).toHaveLength(1);
  });

  it("skips a comment the creator can't read", async () => {
    const t = await setup({ githubComment: null });
    expect(await deliverCommentToTracker(t.deps, t.link, commentEvent(), adapter().a)).toEqual({ skipped: "comment not readable" });
  });
});

describe("ticket comment to GitHub", () => {
  it("posts it on the issue as the GitHub person linked to the author, with where it came from, once", async () => {
    const t = await setup();
    const { a } = adapter();
    expect(await handleTicketComment(t.deps, a, ticketComment())).toBe("sent");
    expect(t.forUser).toHaveBeenCalledWith(77);
    expect(t.addComment).toHaveBeenCalledWith("I_1", `Customer confirmed the fix.\n\n<sub>From [PHQ-12](https://acme.atlassian.net/browse/PHQ-12) in Jira.</sub>\n${FROM_TRACKER_MARKER}`);
    expect(await handleTicketComment(t.deps, a, ticketComment())).toEqual({ skipped: "already copied" });
    expect(t.addComment).toHaveBeenCalledTimes(1);
  });

  it("posts on a discussion", async () => {
    const t = await setup({ link: { githubKind: "discussion", contentNodeId: "D_1" } });
    expect(await handleTicketComment(t.deps, adapter().a, ticketComment())).toBe("sent");
    expect(t.discussionComment).toHaveBeenCalledWith("D_1", expect.stringContaining("Customer confirmed the fix."));
  });

  it("never posts as someone who hasn't linked their tracker account", async () => {
    const t = await setup({ linkAuthor: false });
    expect(await handleTicketComment(t.deps, adapter().a, ticketComment())).toEqual({ skipped: "author not linked" });
    expect(t.addComment).not.toHaveBeenCalled();
  });

  it("skips drafts, routes without syncComments, unlinked tickets, and copies of GitHub comments", async () => {
    expect(await handleTicketComment((await setup({ link: { githubKind: "draft", repository: null } })).deps, adapter().a, ticketComment())).toEqual({ skipped: "drafts have no comments" });
    expect(await handleTicketComment((await setup({ route: { syncComments: false } })).deps, adapter().a, ticketComment())).toEqual({ skipped: "route does not sync comments" });
    expect(await handleTicketComment((await setup()).deps, adapter().a, ticketComment({ externalId: "99999" }))).toEqual({ skipped: "ticket not linked" });
    const echo = await setup();
    expect(await handleTicketComment(echo.deps, adapter({ comment: { id: "c9", text: "Comment on GitHub: https://x\n\nhi", authorId: "jira-ada" } }).a, ticketComment())).toEqual({ skipped: "came from GitHub" });
    expect(echo.addComment).not.toHaveBeenCalled();
  });

  it("won't write to a public repository unless the route allows public writes", async () => {
    const t = await setup({ visibility: "PUBLIC" });
    expect(await handleTicketComment(t.deps, adapter().a, ticketComment())).toEqual({ skipped: "public repository not allowed" });
    const allowed = await setup({ visibility: "PUBLIC", link: { allowPublic: true } });
    expect(await handleTicketComment(allowed.deps, adapter().a, ticketComment())).toBe("sent");
  });

  it("gives the claim back when GitHub fails, so the retry posts it", async () => {
    const t = await setup();
    t.addComment.mockRejectedValueOnce(new Error("GitHub is down"));
    await expect(handleTicketComment(t.deps, adapter().a, ticketComment())).rejects.toThrow("GitHub is down");
    expect(await handleTicketComment(t.deps, adapter().a, ticketComment())).toBe("sent");
  });
});

describe("comment texts", () => {
  it("cuts long comments and says where the rest is", () => {
    expect(textForTracker("x".repeat(40_000), "u").length).toBeLessThanOrEqual(30_000);
    expect(textForTracker("x".repeat(40_000), "u")).toMatch(/continued on GitHub\)$/);
    expect(bodyForGitHub("y".repeat(70_000), link())).toMatch(/continued in Jira\)/);
  });
});

describe("comment webhooks and jobs", () => {
  it("reads a Jira comment_created webhook as ids only", () => {
    const e = parseJiraWebhook(JSON.stringify({ webhookEvent: "comment_created", comment: { id: "10500", author: { accountId: "jira-ada" }, body: "SECRET" }, issue: { id: "10001", key: "PHQ-12" } }));
    expect(e).toEqual({ provider: "jira", kind: "commented", externalId: "10001", commentId: "10500", actorId: "jira-ada", eventKey: expect.any(String) });
    expect(JSON.stringify(e)).not.toContain("SECRET");
  });

  it("reads a Linear Comment create webhook as ids only, and ignores comment updates", () => {
    const body = { type: "Comment", action: "create", data: { id: "cmt-1", issueId: "iss-1", userId: "lin-ada", body: "SECRET" } };
    const e = parseLinearWebhook({}, JSON.stringify(body));
    expect(e).toMatchObject({ provider: "linear", kind: "commented", externalId: "iss-1", commentId: "cmt-1", actorId: "lin-ada" });
    expect(JSON.stringify(e)).not.toContain("SECRET");
    expect(parseLinearWebhook({}, JSON.stringify({ ...body, action: "update" }))).toBeNull();
  });

  it("rebuilds a commented job with its comment id", () => {
    const job: JobEvent = { deliveryId: "k", kind: "jira:commented", subject: "tracker", action: "commented", installationId: null, owner: null, nodeId: "10001", projectNodeId: "10500", contentNodeId: "jira-ada", repositoryNodeId: null, headSha: null };
    expect(inboundFromJob(job)).toEqual({ provider: "jira", kind: "commented", externalId: "10001", commentId: "10500", actorId: "jira-ada", eventKey: "k" });
    expect(inboundFromJob({ ...job, projectNodeId: null })).toBeNull();
  });
});
