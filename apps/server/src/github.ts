import {
  createActingGateways,
  GitHubRequestError,
  GraphQLRequestError,
  NotFoundError,
  RequestBudget,
  type ActingGateways,
  type GraphQLFn,
  type RestFn,
  type RestResponse,
} from "@open-project/core";
import type { GitHubTokens, Store } from "@open-project/store";
import { App, Octokit } from "octokit";
import type { Config } from "./config";
import type { GitHubPort } from "./ports";
import { RateLimitedError } from "./ratelimit";
import { UserTokens } from "./tokens";

type Auth = { token: string; expiresAt?: string; refreshToken?: string; refreshTokenExpiresAt?: string };

/** Reads that answer access questions are cached this long (DESIGN.md 2.3 and 4.4). */
export const READ_CACHE_MS = 5 * 60_000;
/** Retry hint when the local budget is exhausted and GitHub gave no reset time. */
const BUDGET_RETRY_SEC = 60;

function toTokens(a: Auth): GitHubTokens {
  return {
    accessToken: a.token,
    accessTokenExpiresAt: a.expiresAt ? Date.parse(a.expiresAt) : null,
    refreshToken: a.refreshToken ?? null,
    refreshTokenExpiresAt: a.refreshTokenExpiresAt ? Date.parse(a.refreshTokenExpiresAt) : null,
  };
}

/** A small time-bounded map: a value is reused until `now` passes its expiry. */
export class TimedCache<V> {
  private readonly entries = new Map<string, { value: V; until: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.until <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V): void {
    if (this.entries.size >= 10_000) this.sweep();
    this.entries.set(key, { value, until: this.now() + this.ttlMs });
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.entries) if (v.until <= t) this.entries.delete(k);
  }
}

/** At most this many pages (100 deliveries each) are redelivered in one reconcile run. */
const MAX_REDELIVERY_PAGES = 5;

/** The cursor of the rel="next" link in a Link header, if any. VERIFY: GitHub's delivery list uses cursor paging. */
export function nextCursor(link: string | undefined): string | undefined {
  const m = link ? /<[^>]*[?&]cursor=([^&>]+)[^>]*>;\s*rel="next"/.exec(link) : null;
  return m?.[1];
}

/** Reads a header value that may be a string, a number, or missing. */
function header(headers: Record<string, unknown> | undefined, name: string): string | undefined {
  const v = headers?.[name];
  return v === undefined || v === null ? undefined : String(v);
}

/**
 * Feeds GitHub's rate-limit headers into the budget (DESIGN.md 2.5). The resource comes from
 * x-ratelimit-resource when present, otherwise from the request URL (GraphQL posts to /graphql).
 */
export function observeRateLimit(budget: RequestBudget, url: string | undefined, headers: Record<string, unknown> | undefined): void {
  const remaining = header(headers, "x-ratelimit-remaining");
  const limit = header(headers, "x-ratelimit-limit");
  const reset = header(headers, "x-ratelimit-reset");
  if (remaining === undefined || limit === undefined || reset === undefined) return;
  const named = header(headers, "x-ratelimit-resource");
  const resource = named === "graphql" || named === "core" ? named : url === "/graphql" ? "graphql" : "core";
  budget.observe(resource, Number(remaining), Number(limit), Number(reset));
}

/** Seconds GitHub asks us to wait: Retry-After, or the reset time when the quota is empty. */
export function retryAfterFrom(headers: Record<string, unknown> | undefined, nowMs: number): number | undefined {
  const retry = Number(header(headers, "retry-after"));
  if (Number.isFinite(retry) && retry > 0) return Math.ceil(retry);
  if (header(headers, "x-ratelimit-remaining") === "0") {
    const reset = Number(header(headers, "x-ratelimit-reset"));
    if (Number.isFinite(reset)) return Math.max(1, Math.ceil(reset - nowMs / 1000));
  }
  return undefined;
}

/**
 * The budget gate for one principal (DESIGN.md 2.5). admit() runs before a request: it refuses while the
 * budget is paused, and when the budget is spent. failed() runs after a 403 or 429 that carries a retry
 * window, and pauses the principal for that long (a secondary limit).
 */
export function budgetGate(budget: RequestBudget, now: () => number) {
  return {
    budget,
    admit(resource: "core" | "graphql"): void {
      const pausedUntil = budget.pausedUntil();
      if (pausedUntil !== null && pausedUntil > now()) {
        throw new RateLimitedError(Math.max(1, Math.ceil((pausedUntil - now()) / 1000)));
      }
      if (!budget.take(1, resource)) throw new RateLimitedError(BUDGET_RETRY_SEC);
    },
    failed(e: unknown): void {
      const err = e as { status?: number; response?: { headers?: Record<string, unknown> } };
      const retry = retryAfterFrom(err.response?.headers, now());
      if (retry !== undefined && (err.status === 403 || err.status === 429)) budget.pause(now() + retry * 1000);
    },
  };
}

/** Octokit's RequestError as our GitHubRequestError, keeping the status and any retry window. */
export function toGitHubRequestError(e: unknown, nowMs: number): GitHubRequestError {
  const err = e as { status?: number; message?: string; response?: { headers?: Record<string, unknown> } };
  return new GitHubRequestError(err.status ?? 500, err.message ?? "GitHub request failed", retryAfterFrom(err.response?.headers, nowMs));
}

/**
 * Octokit's GraphQL failure as our GraphQLRequestError. A quota exhausted inside a GraphQL response
 * arrives with HTTP 200 and an error of type RATE_LIMITED or a secondary-limit message; those get
 * status 429 here (DESIGN.md 5.5). HTTP failures without GraphQL errors become GitHubRequestError.
 */
export function toGraphQLRequestError(e: unknown, nowMs: number): GraphQLRequestError | GitHubRequestError {
  const err = e as { errors?: { type?: string; message?: string }[]; status?: number; message?: string; response?: { headers?: Record<string, unknown> } };
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const first = err.errors[0] ?? {};
    const message = first.message ?? err.message ?? "GitHub GraphQL request failed";
    const limited = first.type === "RATE_LIMITED" || /rate limit/i.test(message) || header(err.response?.headers, "x-ratelimit-remaining") === "0";
    return new GraphQLRequestError(first.type ?? null, message, limited ? 429 : (err.status ?? 200));
  }
  if (err.status === 502 || err.status === 504) return new GraphQLRequestError(null, err.message ?? "GitHub timed out", err.status);
  return toGitHubRequestError(e, nowMs);
}

/**
 * The Octokit that acts as a signed-in user. The "octokit" package turns on @octokit/plugin-retry and
 * @octokit/plugin-throttling by default. Both are off here:
 * - retry re-sends any request after a 5xx, mutations included (POST /graphql). A createIssue or
 *   addComment that GitHub applied but answered with a 502 would then be sent again, making duplicates.
 * - throttle sleeps inside the request for Retry-After (up to the reset time) and retries, so the route or
 *   job hangs and our hook.error and budget pause never see the first 403 or 429.
 * Rate limits are handled by budgetGate and the outbox backoff instead. `request` is for tests (fetch).
 */
export function userOctokit(token: string, request?: { fetch?: typeof fetch }): Octokit {
  return new Octokit({ auth: token, retry: { enabled: false }, throttle: { enabled: false }, ...(request ? { request } : {}) });
}

/**
 * Everything that talks to GitHub as *someone*: the App (installations) or a signed-in user.
 * Interfaces act as the user (ADR 0003); background reads use installation tokens (core read gateways).
 */
export class GitHub implements GitHubPort {
  readonly app: App;
  readonly tokens: UserTokens;
  private readonly budgets = new Map<number, RequestBudget>();
  private readonly reads: TimedCache<boolean>;
  private readonly now: () => number;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.reads = new TimedCache<boolean>(READ_CACHE_MS, this.now);
    this.app = new App({
      appId: config.github.appId,
      privateKey: config.github.privateKey,
      oauth: { clientId: config.github.clientId, clientSecret: config.github.clientSecret },
    });
    this.tokens = new UserTokens(
      store,
      async (refreshToken) => {
        const { authentication } = await this.app.oauth.refreshToken({ refreshToken });
        return toTokens(authentication as Auth);
      },
      this.now,
    );
  }

  authorizeUrl(state: string): string {
    return this.app.oauth.getWebFlowAuthorizationUrl({
      state,
      redirectUrl: `${this.config.publicUrl}/auth/github/callback`,
    }).url;
  }

  /** Complete the OAuth web flow and persist the user. Returns their GitHub id. */
  async completeLogin(code: string): Promise<{ githubId: number; login: string }> {
    const { authentication } = await this.app.oauth.createToken({ code });
    const tokens = toTokens(authentication as Auth);
    const me = await new Octokit({ auth: tokens.accessToken }).rest.users.getAuthenticated();
    await this.store.upsertUser({ githubId: me.data.id, login: me.data.login, tokens });
    return { githubId: me.data.id, login: me.data.login };
  }

  /** One budget per principal (DESIGN.md 2.5). Counters live in process (D11). */
  budgetFor(githubId: number): RequestBudget {
    let budget = this.budgets.get(githubId);
    if (!budget) {
      budget = new RequestBudget({ perHour: 5000, reserve: 0.2, now: this.now });
      this.budgets.set(githubId, budget);
    }
    return budget;
  }

  /**
   * Gateways acting as the user (ADR 0003). Every REST and GraphQL call is checked against the user's
   * budget and pause before it is sent, and GitHub's rate-limit headers update the budget afterwards.
   */
  async forUser(githubId: number): Promise<ActingGateways> {
    const token = await this.tokens.get(githubId);
    const gate = budgetGate(this.budgetFor(githubId), this.now);
    const octokit = userOctokit(token);
    const now = this.now;

    octokit.hook.before("request", (options) => gate.admit(options.url === "/graphql" ? "graphql" : "core"));
    octokit.hook.after("request", (response, options) => observeRateLimit(gate.budget, options.url, response.headers));
    octokit.hook.error("request", async (error, options) => {
      const err = error as { response?: { headers?: Record<string, unknown> } };
      if (err.response) observeRateLimit(gate.budget, options.url, err.response.headers);
      gate.failed(error);
      throw error;
    });

    const gql: GraphQLFn = async (query, variables) => {
      try {
        return await octokit.graphql(query, variables);
      } catch (e) {
        if (e instanceof RateLimitedError) throw e;
        throw toGraphQLRequestError(e, now());
      }
    };
    const rest: RestFn = async <T>(route: string, params?: Record<string, unknown>): Promise<RestResponse<T>> => {
      try {
        const r = await octokit.request(route as "GET /", (params ?? {}) as Record<string, never>);
        return { status: r.status, data: r.data as T, headers: r.headers as Record<string, string | undefined> };
      } catch (e) {
        if (e instanceof RateLimitedError) throw e;
        throw toGitHubRequestError(e, now());
      }
    };
    return createActingGateways({ gql, rest });
  }

  /** Cached 5 minutes, user token only. A null node is no access (DESIGN.md 4.4). */
  async viewerCanRead(githubId: number, repositoryNodeId: string): Promise<boolean> {
    return this.cachedRead(`repo:${githubId}:${repositoryNodeId}`, async () => {
      const g = await this.forUser(githubId);
      return g.access.canReadRepository(repositoryNodeId);
    });
  }

  /**
   * Issues and pull requests are readable when the node query returns them. Drafts (DI_ node ids) pass
   * because they belong to the project the subscriber already reads. VERIFY: the DI_ prefix of draft ids.
   */
  async contentReadable(githubId: number, contentNodeId: string): Promise<boolean> {
    return this.cachedRead(`content:${githubId}:${contentNodeId}`, async () => {
      if (contentNodeId.startsWith("DI_")) return true;
      const g = await this.forUser(githubId);
      if ((await g.issues.getByNodeId(contentNodeId)) !== null) return true;
      return (await g.pulls.getByNodeId(contentNodeId)) !== null;
    });
  }

  /** The project's owner is readable only to people who can read the project (not found otherwise). */
  async projectReadable(githubId: number, projectNodeId: string): Promise<boolean> {
    return this.cachedRead(`project:${githubId}:${projectNodeId}`, async () => {
      const g = await this.forUser(githubId);
      try {
        await g.projects.getProjectOwner(projectNodeId);
        return true;
      } catch (e) {
        if (e instanceof NotFoundError) return false;
        throw e;
      }
    });
  }

  private async cachedRead(key: string, load: () => Promise<boolean>): Promise<boolean> {
    const hit = this.reads.get(key);
    if (hit !== undefined) return hit;
    const value = await load();
    this.reads.set(key, value);
    return value;
  }

  /** Find the App installation for an org or user, or null if open.project isn't installed there. */
  async installationIdForOwner(owner: string): Promise<number | null> {
    const lookups = [
      () => this.app.octokit.request("GET /orgs/{org}/installation", { org: owner }),
      () => this.app.octokit.request("GET /users/{username}/installation", { username: owner }),
    ];
    for (const lookup of lookups) {
      try {
        return (await lookup()).data.id;
      } catch (err) {
        if ((err as { status?: number }).status !== 404) throw err;
      }
    }
    return null;
  }

  /**
   * Redeliver the App's failed webhook deliveries (DESIGN.md 2.4 and D33). GitHub never redelivers
   * on its own; deliveries it did not record as failed are not recovered. Returns the count sent.
   * VERIFY: list endpoint status value "failure" and the attempts endpoint (openapi-types apps/*).
   */
  async redeliverFailedDeliveries(): Promise<number> {
    const request = this.app.octokit.request as unknown as DeliveryRequest;
    return redeliverFailed(request, this.store, console);
  }
}

/** The two App webhook-delivery routes redeliverFailed uses, as Octokit's request function answers them. */
export type DeliveryRequest = (
  route: string,
  params: Record<string, unknown>,
) => Promise<{ data: unknown; headers: { link?: string | undefined } }>;

interface ListedDelivery {
  id: number;
  guid: string;
  status_code?: number | null;
  redelivery?: boolean;
}

/**
 * Redelivers each failed delivery once (DESIGN.md 2.4: only those not in the ledger).
 * - Deliveries are grouped by guid (the X-GitHub-Delivery id the ledger keys on). GitHub keeps the original
 *   failed entry listed after a successful redelivery, and lists every failed redelivery as a new entry, so
 *   sending one attempt per entry would resend recovered deliveries forever and double the failing ones.
 * - Entries that are themselves redeliveries are not sent again, and a guid with any 2xx attempt is skipped.
 * - A guid already in webhook_deliveries was processed, so it is skipped.
 * - A failed attempt (for example a 422 for an old delivery) is logged and the loop goes on.
 */
export async function redeliverFailed(
  request: DeliveryRequest,
  store: Pick<Store, "knownDeliveries">,
  log: Pick<Console, "warn">,
): Promise<number> {
  const originals = new Map<string, ListedDelivery>();
  const succeeded = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_REDELIVERY_PAGES; page++) {
    const listed = await request("GET /app/hook/deliveries", { status: "failure", per_page: 100, ...(cursor ? { cursor } : {}) });
    for (const d of listed.data as ListedDelivery[]) {
      if (typeof d.guid !== "string" || typeof d.id !== "number") continue;
      if (typeof d.status_code === "number" && d.status_code >= 200 && d.status_code < 300) {
        succeeded.add(d.guid);
        continue;
      }
      if (d.redelivery) continue;
      if (!originals.has(d.guid)) originals.set(d.guid, d);
    }
    cursor = nextCursor(listed.headers.link);
    if (!cursor) break;
  }
  const candidates = [...originals.values()].filter((d) => !succeeded.has(d.guid));
  const known = candidates.length > 0 ? await store.knownDeliveries(candidates.map((d) => d.guid)) : new Set<string>();
  let sent = 0;
  let failed = 0;
  for (const d of candidates) {
    if (known.has(d.guid)) continue;
    try {
      await request("POST /app/hook/deliveries/{delivery_id}/attempts", { delivery_id: d.id });
      sent += 1;
    } catch (err) {
      failed += 1;
      log.warn({ deliveryId: d.guid, status: (err as { status?: number }).status ?? null }, "redelivery attempt failed");
    }
  }
  if (failed > 0) log.warn({ sent, failed }, "some failed deliveries could not be redelivered");
  return sent;
}
