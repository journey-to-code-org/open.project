import type { GitHubTokens, Store } from "@open-project/store";

export type Refresher = (refreshToken: string) => Promise<GitHubTokens>;

export class ReauthRequired extends Error {
  constructor(public readonly githubId: number) {
    super("GitHub authorization expired; sign in again");
    this.name = "ReauthRequired";
  }
}

const SKEW_MS = 5 * 60_000;

/**
 * Hands out a valid user-to-server token for a GitHub user, refreshing when close to expiry.
 *
 * GitHub refresh tokens are single-use, so concurrent callers for the same user must share
 * one refresh — otherwise the loser burns the new token and the user gets logged out.
 */
export class UserTokens {
  private inflight = new Map<number, Promise<string>>();

  constructor(
    private readonly store: Store,
    private readonly refresh: Refresher,
    private readonly now: () => number = Date.now,
  ) {}

  async get(githubId: number): Promise<string> {
    const user = await this.store.getUser(githubId);
    if (!user) throw new ReauthRequired(githubId);
    const t = user.tokens;
    if (t.accessTokenExpiresAt === null || t.accessTokenExpiresAt - SKEW_MS > this.now()) return t.accessToken;

    let p = this.inflight.get(githubId);
    if (!p) {
      p = (async () => {
        if (!t.refreshToken || (t.refreshTokenExpiresAt !== null && t.refreshTokenExpiresAt < this.now())) {
          throw new ReauthRequired(githubId);
        }
        let fresh: GitHubTokens;
        try {
          fresh = await this.refresh(t.refreshToken);
        } catch {
          throw new ReauthRequired(githubId);
        }
        await this.store.upsertUser({ ...user, tokens: fresh });
        return fresh.accessToken;
      })().finally(() => this.inflight.delete(githubId));
      this.inflight.set(githubId, p);
    }
    return p;
  }
}
