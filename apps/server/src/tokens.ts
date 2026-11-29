import { GitHubRequestError } from "@open-project/core";
import type { GitHubTokens, Store } from "@open-project/store";

export type Refresher = (refreshToken: string) => Promise<GitHubTokens>;

export class ReauthRequired extends Error {
  constructor(public readonly githubId: number) {
    super("GitHub authorization expired; sign in again");
    this.name = "ReauthRequired";
  }
}

const SKEW_MS = 5 * 60_000;
/** Writes of a just-rotated token tried before it is held in memory instead. */
const SAVE_ATTEMPTS = 3;

type UserRecord = NonNullable<Awaited<ReturnType<Store["getUser"]>>>;

/**
 * True when GitHub's answer means the grant is gone for good. @octokit/oauth-methods turns an OAuth error
 * body (bad_refresh_token and the like, sent with HTTP 200) into a RequestError with status 400 and the body
 * on response.data; a 401 from the token endpoint means the same. Network errors, timeouts and 5xx are not:
 * they are retried, so a brief outage never turns into a lost sign-in.
 */
export function isGrantGone(err: unknown): boolean {
  const e = err as { status?: unknown; response?: { data?: { error?: unknown } } } | null;
  if (typeof e?.response?.data?.error === "string") return true;
  return e?.status === 400 || e?.status === 401;
}

const expiring = (t: GitHubTokens, now: number) => t.accessTokenExpiresAt !== null && t.accessTokenExpiresAt - SKEW_MS <= now;

/**
 * Hands out a valid user-to-server token for a GitHub user, refreshing when close to expiry.
 *
 * GitHub refresh tokens are single-use, so concurrent callers for the same user must share
 * one refresh — otherwise the loser burns the new token and the user gets logged out.
 */
export class UserTokens {
  private inflight = new Map<number, Promise<string>>();
  /**
   * Rotated tokens whose store write failed. GitHub has already spent the old refresh token, so these are
   * the only valid ones; they are used, and written again, until a write succeeds.
   */
  private unsaved = new Map<number, UserRecord>();

  constructor(
    private readonly store: Store,
    private readonly refresh: Refresher,
    private readonly now: () => number = Date.now,
  ) {}

  async get(githubId: number): Promise<string> {
    const held = this.unsaved.get(githubId);
    if (held) {
      await this.save(held);
      if (!expiring(held.tokens, this.now())) return held.tokens.accessToken;
    }
    const user = held ?? (await this.store.getUser(githubId));
    if (!user) throw new ReauthRequired(githubId);
    const t = user.tokens;
    if (!expiring(t, this.now())) return t.accessToken;

    let p = this.inflight.get(githubId);
    if (!p) {
      p = (async () => {
        // Another caller may have refreshed while this one waited for the store: re-read before spending
        // the refresh token, which GitHub rotates and accepts once (D41).
        const current = this.unsaved.get(githubId) ?? (await this.store.getUser(githubId)) ?? user;
        const ct = current.tokens;
        if (!expiring(ct, this.now())) return ct.accessToken;
        if (!ct.refreshToken || (ct.refreshTokenExpiresAt !== null && ct.refreshTokenExpiresAt < this.now())) {
          throw new ReauthRequired(githubId);
        }
        let fresh: GitHubTokens;
        try {
          fresh = await this.refresh(ct.refreshToken);
        } catch (err) {
          // Only a grant GitHub says is gone means signing in again. Anything else is transient: callers
          // retry (outbox backoff, workflow retry) instead of disabling the person's rules and schedules.
          if (isGrantGone(err)) throw new ReauthRequired(githubId);
          throw new GitHubRequestError(503, "Refreshing the GitHub sign-in failed; try again shortly");
        }
        await this.save({ ...current, tokens: fresh });
        return fresh.accessToken;
      })().finally(() => this.inflight.delete(githubId));
      this.inflight.set(githubId, p);
    }
    return p;
  }

  /** Writes the record, retrying; when every attempt fails the record is held in memory, never lost. */
  private async save(record: UserRecord): Promise<void> {
    for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt++) {
      try {
        await this.store.upsertUser(record);
        this.unsaved.delete(record.githubId);
        return;
      } catch {
        // Retry; after the last failure the record is held below.
      }
    }
    this.unsaved.set(record.githubId, record);
  }
}
