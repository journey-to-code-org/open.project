import type { ActingGateways } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { buildApp } from "../../app";
import { LiveFeed, type FeedAccess } from "../../live-feed";
import type { GitHubPort } from "../../ports";
import { createFakeGitHubPort } from "../../testing/fake-github";

const event = (p: Partial<JobEvent>): JobEvent => ({
  deliveryId: "d",
  kind: "project_item.edited",
  subject: "project_item",
  action: "edited",
  installationId: 1,
  owner: "o",
  nodeId: null,
  projectNodeId: "P1",
  contentNodeId: "C1",
  repositoryNodeId: null,
  headSha: null,
  ...p,
});

const open: { abort?: () => void } = {};
afterEach(() => open.abort?.());

async function start(access: Partial<FeedAccess> = {}, overrides: Partial<GitHubPort> = {}) {
  const store = new MemoryStore();
  const feed = new LiveFeed({
    access: { viewerCanRead: async () => true, contentReadable: async () => true, projectReadable: async () => true, ...access },
  });
  const github = createFakeGitHubPort({ projectReadable: vi.fn(async () => true), ...overrides });
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed,
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  const sid = await store.createSession(7, 60_000);
  const cookie = `op_sid=${encodeURIComponent(app.signCookie(sid))}`;
  return { app, feed, github, port, cookie, store };
}

/** Reads the stream until `until` appears in the accumulated text, or the stream ends. */
async function readUntil(body: ReadableStream<Uint8Array>, until: string, timeoutMs = 2_000): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!text.includes(until) && Date.now() < deadline) {
    const { value, done } = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 200))]);
    if (done) break;
    if (value) text += decoder.decode(value);
  }
  return text;
}

describe("GET /api/events", () => {
  it("streams project item invalidations with no node id to the signed-in reader", async () => {
    const { app, feed, port, cookie } = await start();
    const ac = new AbortController();
    open.abort = () => ac.abort();
    const res = await fetch(`http://127.0.0.1:${port}/api/events?projectId=P1`, { headers: { cookie }, signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    await feed.handle(event({ contentNodeId: "C1" }));
    await feed.handle(event({ projectNodeId: "P2" }));
    const text = await readUntil(res.body!, "projectNodeId");
    expect(text).toContain('data: {"kind":"project_item.edited","projectNodeId":"P1"}');
    expect(text.match(/data: /g)?.length).toBe(1);
    expect(text).not.toContain("C1");

    ac.abort();
    await app.close();
  });

  it("does not stream an item whose content the reader cannot see", async () => {
    const { app, feed, port, cookie } = await start({ contentReadable: async () => false });
    const ac = new AbortController();
    open.abort = () => ac.abort();
    const res = await fetch(`http://127.0.0.1:${port}/api/events?projectId=P1`, { headers: { cookie }, signal: ac.signal });
    await feed.handle(event({ contentNodeId: "C-private" }));
    const text = await readUntil(res.body!, "never-arrives", 500);
    expect(text).not.toContain("data:");
    ac.abort();
    await app.close();
  });

  it("ends the stream with the session's logout", async () => {
    const { app, feed, port, cookie } = await start();
    const ac = new AbortController();
    open.abort = () => ac.abort();
    const res = await fetch(`http://127.0.0.1:${port}/api/events?projectId=P1`, { headers: { cookie }, signal: ac.signal });
    expect(feed.size).toBe(1);
    feed.closeUser(7);
    const text = await readUntil(res.body!, "never-arrives", 300);
    expect(text).toContain(": connected");
    expect(feed.size).toBe(0);
    await app.close();
  });

  it("answers 404 for a project the caller cannot read, and does not open a stream", async () => {
    const { app, github, port, cookie, feed } = await start();
    vi.mocked(github.projectReadable).mockResolvedValueOnce(false);
    const res = await fetch(`http://127.0.0.1:${port}/api/events?projectId=P1`, { headers: { cookie } });
    expect(res.status).toBe(404);
    expect(feed.size).toBe(0);
    await app.close();
  });
});

describe("GET /api/events status and repository scope", () => {
  const projects = { getProjectOwner: vi.fn(async () => "acme") };
  const repos = { getRepo: vi.fn(async (owner: string, name: string) => ({ id: `R_${owner}_${name}` })) };
  const acting = { projects, repos } as unknown as ActingGateways;

  it("sends event: status with installed true after connect when the project owner has the App", async () => {
    const installationIdForOwner = vi.fn(async (owner: string) => (owner === "acme" ? 42 : null));
    const { app, port, cookie } = await start({}, { forUser: vi.fn(async () => acting), installationIdForOwner });
    const ac = new AbortController();
    open.abort = () => ac.abort();
    const res = await fetch(`http://127.0.0.1:${port}/api/events?projectId=P1`, { headers: { cookie }, signal: ac.signal });
    expect(res.status).toBe(200);
    const text = await readUntil(res.body!, "installed");
    expect(text.indexOf(": connected")).toBeLessThan(text.indexOf("event: status"));
    expect(text).toContain('event: status\ndata: {"installed":true}\n\n');
    expect(installationIdForOwner).toHaveBeenCalledWith("acme");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    ac.abort();
    await app.close();
  });

  it("streams a readable repository by ?repo=owner/name and reports installed false", async () => {
    const viewerCanRead = vi.fn(async () => true);
    const { app, feed, port, cookie } = await start({}, { forUser: vi.fn(async () => acting), viewerCanRead, installationIdForOwner: vi.fn(async () => null) });
    const ac = new AbortController();
    open.abort = () => ac.abort();
    const res = await fetch(`http://127.0.0.1:${port}/api/events?repo=octo/web`, { headers: { cookie }, signal: ac.signal });
    expect(res.status).toBe(200);
    expect(viewerCanRead).toHaveBeenCalledWith(7, "R_octo_web");
    await feed.handle(event({ subject: "issue", kind: "issue.closed", projectNodeId: null, repositoryNodeId: "R_octo_web", nodeId: "I_9" }));
    const text = await readUntil(res.body!, "I_9");
    expect(text).toContain('data: {"kind":"issue.closed","repositoryNodeId":"R_octo_web","nodeId":"I_9"}');
    expect(text).toContain('data: {"installed":false}');
    ac.abort();
    await app.close();
  });

  it("answers 404 for a repository the caller cannot read, and 400 for a malformed repo", async () => {
    const { app, port, cookie, feed } = await start({}, { forUser: vi.fn(async () => acting), viewerCanRead: vi.fn(async () => false) });
    expect((await fetch(`http://127.0.0.1:${port}/api/events?repo=octo/secret`, { headers: { cookie } })).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/api/events?repo=not-a-repo`, { headers: { cookie } })).status).toBe(400);
    expect(feed.size).toBe(0);
    await app.close();
  });
});
