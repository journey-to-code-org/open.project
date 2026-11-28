import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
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
});
