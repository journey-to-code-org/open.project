// Push routes (ADR 0015): everything is about the signed-in person. Session user 7.
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import type { PushRuntime } from "../../push";
import { createFakeGitHubPort } from "../../testing/fake-github";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: "BPkey", auth: "authkey" } };

async function setup(withPush = true) {
  const store = new MemoryStore();
  for (const id of [7, 8]) await store.upsertUser({ githubId: id, login: `u${id}`, tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  const sendTest = vi.fn(async () => ({ sent: 1, removed: 0 }));
  const push = withPush ? ({ publicKey: "BPUBLIC", sinkNames: async () => [], sinkFor: () => null, sendTest } as PushRuntime) : null;
  const app = await buildApp({
    store,
    github: createFakeGitHubPort(),
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
    push,
  });
  const sid = { 7: app.signCookie(await store.createSession(7, 60_000)), 8: app.signCookie(await store.createSession(8, 60_000)) };
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, as: 7 | 8 = 7) =>
    app.inject({
      method,
      url,
      cookies: { op_sid: sid[as] },
      headers: { "user-agent": CHROME, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
      ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    });
  return { app, store, call, sendTest };
}

describe("push routes", () => {
  it("registers this browser, labelled from its user agent, and lists it without the endpoint", async () => {
    const { call, store } = await setup();
    const r = await call("POST", "/api/me/push/devices", subscription);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ label: "Chrome on macOS" });
    const view = await call("GET", "/api/me/push");
    expect(view.json()).toMatchObject({ available: true, publicKey: "BPUBLIC", preferences: { reviewRequested: true, assigned: true, mentioned: true } });
    expect(view.json().devices).toHaveLength(1);
    expect(view.body).not.toContain("fcm.googleapis.com");
    expect((await store.pushTargets(7))[0]?.endpoint).toBe(subscription.endpoint);
  });

  it("refuses an endpoint that is not a browser push service", async () => {
    const { call, store } = await setup();
    for (const endpoint of ["https://169.254.169.254/latest", "http://fcm.googleapis.com/x", "https://evil.example/push"]) {
      expect((await call("POST", "/api/me/push/devices", { ...subscription, endpoint })).statusCode).toBe(400);
    }
    expect(await store.pushDevices(7)).toEqual([]);
  });

  it("removes only the caller's own device", async () => {
    const { call } = await setup();
    const { id } = (await call("POST", "/api/me/push/devices", subscription)).json();
    expect((await call("DELETE", `/api/me/push/devices/${id}`, {}, 8)).statusCode).toBe(404);
    expect((await call("DELETE", `/api/me/push/devices/${id}`, {})).statusCode).toBe(204);
    expect((await call("GET", "/api/me/push")).json().devices).toEqual([]);
  });

  it("saves the caller's switches", async () => {
    const { call } = await setup();
    expect((await call("PUT", "/api/me/push/preferences", { reviewRequested: false, assigned: true, mentioned: false })).statusCode).toBe(204);
    expect((await call("GET", "/api/me/push")).json().preferences).toEqual({ reviewRequested: false, assigned: true, mentioned: false });
    expect((await call("PUT", "/api/me/push/preferences", { reviewRequested: false })).statusCode).toBe(400);
  });

  it("sends a test to the caller's devices", async () => {
    const { call, sendTest } = await setup();
    expect((await call("POST", "/api/me/push/test", {})).json()).toEqual({ sent: 1, removed: 0 });
    expect(sendTest).toHaveBeenCalledWith(7);
  });

  it("says push is off without VAPID keys, and refuses to register", async () => {
    const { call } = await setup(false);
    expect((await call("GET", "/api/me/push")).json()).toMatchObject({ available: false, publicKey: null, devices: [] });
    expect((await call("POST", "/api/me/push/devices", subscription)).statusCode).toBe(404);
    expect((await call("POST", "/api/me/push/test", {})).statusCode).toBe(404);
  });

  it("needs a signed-in person", async () => {
    const { app } = await setup();
    expect((await app.inject({ method: "GET", url: "/api/me/push" })).statusCode).toBe(401);
  });
});
