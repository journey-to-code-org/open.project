// The setup checklist (GET /api/me/setup). Session user 7. Accounts come from the person's own gateway.
import type { ActingGateways } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";
import type { SetupFeatures } from "./setup";

async function setup(features?: SetupFeatures) {
  const store = new MemoryStore();
  await store.upsertUser({ githubId: 7, login: "mikey", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  const viewerAccounts = vi.fn(async () => [
    { login: "mikey", kind: "user" as const },
    { login: "acme", kind: "organization" as const },
  ]);
  const github = createFakeGitHubPort({
    forUser: vi.fn(async () => ({ account: { viewerAccounts } }) as unknown as ActingGateways),
    installationIdForOwner: vi.fn(async (owner: string) => (owner === "acme" ? 42 : null)),
  });
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
    ...(features ? { features } : {}),
  });
  const sid = app.signCookie(await store.createSession(7, 60_000));
  const get = () => app.inject({ url: "/api/me/setup", cookies: { op_sid: sid } });
  return { app, store, get, viewerAccounts };
}

const ALL: SetupFeatures = { discord: true, slack: true, trackers: ["jira", "linear"], push: true, appInstallUrl: "https://github.com/apps/open-project/installations/new" };

describe("GET /api/me/setup", () => {
  it("says where the GitHub App is installed, and what the person has linked", async () => {
    const { store, get, viewerAccounts } = await setup(ALL);
    await store.linkDiscord("d1", 7);
    await store.linkChatIdentity("slack", "T1:U1", 7);
    await store.addPushDevice({ githubId: 7, endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: { p256dh: "p", auth: "a" }, label: "Chrome" });
    const r = await get();
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      accounts: [
        { login: "mikey", kind: "user", installed: false },
        { login: "acme", kind: "organization", installed: true },
      ],
      appInstallUrl: ALL.appInstallUrl,
      discord: { available: true, linked: true },
      slack: { available: true, linked: true },
      teams: { available: true, linked: false },
      trackers: [
        { provider: "jira", linked: false },
        { provider: "linear", linked: false },
      ],
      push: { available: true, devices: 1 },
    });
    expect(viewerAccounts).toHaveBeenCalledWith(25);
  });

  it("reports optional steps as unavailable when the server hasn't set them up", async () => {
    const r = (await (await setup()).get()).json();
    expect(r).toMatchObject({ appInstallUrl: null, discord: { available: false }, slack: { available: false }, trackers: [], push: { available: false, devices: 0 } });
  });

  it("needs a signed-in person", async () => {
    const { app } = await setup(ALL);
    expect((await app.inject({ url: "/api/me/setup" })).statusCode).toBe(401);
  });
});
