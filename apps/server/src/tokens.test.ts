import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { GitHubRequestError } from "@open-project/core";
import { ReauthRequired, UserTokens } from "./tokens";

const HOUR = 3_600_000;

async function setup(expiresAt: number | null, refreshToken: string | null = "r1") {
  const now = 10 * HOUR;
  const store = new MemoryStore(() => now);
  await store.upsertUser({
    githubId: 1,
    login: "mikey",
    tokens: { accessToken: "old", accessTokenExpiresAt: expiresAt, refreshToken, refreshTokenExpiresAt: null },
  });
  const refresh = vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 5));
    return { accessToken: "new", accessTokenExpiresAt: now + 8 * HOUR, refreshToken: "r2", refreshTokenExpiresAt: null };
  });
  return { store, refresh, tokens: new UserTokens(store, refresh, () => now), now };
}

describe("UserTokens", () => {
  it("returns a fresh token without refreshing", async () => {
    const { tokens, refresh, now } = await setup(10 * HOUR + 2 * HOUR);
    expect(await tokens.get(1)).toBe("old");
    expect(refresh).not.toHaveBeenCalled();
    void now;
  });

  it("returns non-expiring tokens as-is", async () => {
    const { tokens } = await setup(null);
    expect(await tokens.get(1)).toBe("old");
  });

  it("refreshes near expiry exactly once under concurrency, and persists the rotation", async () => {
    const { tokens, refresh, store } = await setup(10 * HOUR + 60_000);
    const results = await Promise.all([tokens.get(1), tokens.get(1), tokens.get(1)]);
    expect(results).toEqual(["new", "new", "new"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect((await store.getUser(1))?.tokens.refreshToken).toBe("r2");
  });

  it("asks for reauth when there is no refresh token or the user is unknown", async () => {
    const { tokens } = await setup(0, null);
    await expect(tokens.get(1)).rejects.toBeInstanceOf(ReauthRequired);
    await expect(tokens.get(999)).rejects.toBeInstanceOf(ReauthRequired);
  });

  it("treats a transient refresh failure as retryable, not as a lost sign-in", async () => {
    const { tokens, refresh } = await setup(10 * HOUR + 60_000);
    for (const err of [Object.assign(new Error("Bad Gateway"), { status: 502 }), Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" })]) {
      refresh.mockRejectedValueOnce(err);
      const out = await tokens.get(1).catch((e: unknown) => e);
      expect(out).not.toBeInstanceOf(ReauthRequired);
      expect(out).toBeInstanceOf(GitHubRequestError);
      expect((out as GitHubRequestError).status).toBe(503);
    }
    // The next call refreshes normally.
    expect(await tokens.get(1)).toBe("new");
  });

  it("asks for reauth when GitHub says the refresh grant is gone", async () => {
    const { tokens, refresh } = await setup(10 * HOUR + 60_000);
    // @octokit/oauth-methods throws status 400 with the OAuth error body for bad_refresh_token.
    refresh.mockRejectedValueOnce(Object.assign(new Error("bad_refresh_token"), { status: 400, response: { data: { error: "bad_refresh_token" } } }));
    await expect(tokens.get(1)).rejects.toBeInstanceOf(ReauthRequired);
  });

  it("keeps a rotated token when the store write fails, and does not spend the old refresh token again", async () => {
    const { tokens, refresh, store } = await setup(10 * HOUR + 60_000);
    const write = vi.spyOn(store, "upsertUser").mockRejectedValue(new Error("pool error"));
    expect(await tokens.get(1)).toBe("new");
    expect(await tokens.get(1)).toBe("new");
    expect(refresh).toHaveBeenCalledTimes(1);
    write.mockRestore();
    expect(await tokens.get(1)).toBe("new");
    expect((await store.getUser(1))?.tokens.refreshToken).toBe("r2");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not spend a refresh token that another refresh already rotated (D41)", async () => {
    const { tokens, refresh, store, now } = await setup(10 * HOUR + 60_000);
    // The caller read a stale record, but by the time its refresh starts the store holds the rotated token.
    const stale = await store.getUser(1);
    await store.upsertUser({
      githubId: 1,
      login: "mikey",
      tokens: { accessToken: "rotated", accessTokenExpiresAt: now + 8 * HOUR, refreshToken: "r2", refreshTokenExpiresAt: null },
    });
    const spy = vi.spyOn(store, "getUser").mockResolvedValueOnce(stale);
    expect(await tokens.get(1)).toBe("rotated");
    expect(refresh).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
