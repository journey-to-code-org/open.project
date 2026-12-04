// Shared pieces of the JSON API (DESIGN.md 5.0 and 5.5). Fragments are JSON Schema for Fastify route schemas.
import {
  AssigneeConflictError,
  FieldConflictError,
  DiscussionsDisabledError,
  GateFailedError,
  GitHubRequestError,
  GraphQLRequestError,
  GraphQLWriteBlockedError,
  HeadMovedError,
  InvalidInputError,
  ListTruncatedError,
  NotFoundError,
  type ActingGateways,
  type ProjectReads,
  type RepoGateConfig,
} from "@open-project/core";
import type { Store } from "@open-project/store";
import type { LiveFeed } from "../../live-feed";
import type { GitHubPort } from "../../ports";
import { RateLimitedError } from "../../ratelimit";
import { ReauthRequired } from "../../tokens";

export { RateLimitedError };

export interface ApiOptions {
  store: Store;
  github: GitHubPort;
  feed: LiveFeed;
  /** Per-user limits per minute. Defaults are 60 mutations and 120 reads (DESIGN.md 2.5). Tests raise them. */
  limits?: { mutationsPerMinute?: number; readsPerMinute?: number };
  /**
   * Parsed REPO_GATES (config.ts, DESIGN.md 5.4). main.ts passes config.repoGates. When it is absent (tests),
   * the repos, pulls and automation routes parse process.env.REPO_GATES themselves.
   */
  repoGates?: RepoGateConfig[];
}

/** Gateways that act as the signed-in user (ADR 0003). Route handlers call this per request. */
export async function gatewayFor(opts: ApiOptions, githubId: number | null): Promise<ActingGateways["projects"]> {
  return (await opts.github.forUser(githubId!)).projects;
}

export const fragments = {
  owner: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}$" },
  repo: { type: "string", pattern: "^[A-Za-z0-9._-]{1,100}$", not: { enum: [".", ".."] } },
  node: { type: "string", minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9_=-]+$" },
  num: { type: "integer", minimum: 1, maximum: 2147483647 },
  title: { type: "string", minLength: 1, maxLength: 256 },
  body: { type: "string", maxLength: 65536 },
  hex40: { type: "string", pattern: "^[0-9a-f]{40}$" },
  color: { type: "string", pattern: "^[0-9a-fA-F]{6}$" },
  ymd: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  branch: { type: "string", minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9._/-]+$" },
  cursor: { type: "string", maxLength: 512 },
} as const;

/** A project item that is not in the project named by the path (DESIGN.md 5.0, rule 14). Maps to 404. */
export class ItemNotInProjectError extends NotFoundError {
  constructor() {
    super("Item in this project");
  }
}

/**
 * A merge or update whose head moved since the caller last read it (DESIGN.md 5.5). Maps to 409. This is core's
 * class, which PullGateway.merge throws, re-exported so routes and tests import one class from here.
 */
export { HeadMovedError };

/**
 * Refuse a project item that does not belong to the project in the path (DESIGN.md 5.0, rules 14 and 22).
 * Deviation: the contract lists two arguments, but checking membership needs a GitHub read, so the
 * caller passes its ProjectReads as the first argument.
 */
export async function assertItemInProject(projects: ProjectReads, projectNodeId: string, itemId: string): Promise<void> {
  const item = await projects.getItem(itemId);
  if (item.project.id !== projectNodeId) throw new ItemNotInProjectError();
}

const SECRET_LIKE = /(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|Bearer\s+\S+|https?:\/\/\S+|[a-f0-9]{40,})/gi;

/** Fixed, short text for a message that came from GitHub. Never returns secrets or URLs (rule 25). */
export function sanitize(message: string | undefined | null, fallback = "GitHub rejected the request"): string {
  const cleaned = (message ?? "").replace(SECRET_LIKE, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 200);
  return cleaned || fallback;
}

export interface MappedError {
  status: number;
  body: { error: string; gate?: string; reauth?: true };
  retryAfterSec?: number;
  /** True when the error is unexpected and its stack should be logged. Never returned to the client. */
  log: boolean;
}

const GITHUB_UNAVAILABLE = "GitHub is unavailable";
const LIMITED = "GitHub is limiting requests. Try again shortly.";

/**
 * The error mapping of DESIGN.md 5.5, one branch per row. Pure, so the matrix is tested directly.
 * Fastify's own client errors (unsupported media type, payload too large) keep their status (deviation).
 */
export function mapError(err: unknown): MappedError {
  const e = err as (Error & { statusCode?: number; validation?: unknown; gate?: string }) | undefined;
  if (e?.validation) return { status: 400, body: { error: sanitize(e.message, "Invalid request") }, log: false };
  if (err instanceof NotFoundError) return { status: 404, body: { error: err.message }, log: false };
  if (err instanceof DiscussionsDisabledError) {
    return { status: 409, body: { error: "Discussions are not enabled on this repository" }, log: false };
  }
  if (err instanceof AssigneeConflictError) return { status: 409, body: { error: err.message }, log: false };
  if (err instanceof FieldConflictError) return { status: 409, body: { error: err.message }, log: false };
  if (err instanceof HeadMovedError) return { status: 409, body: { error: err.message }, log: false };
  // Core refuses an input GitHub would reject (D26 and the gateways' own checks): the caller's fault, 400.
  if (err instanceof InvalidInputError) return { status: 400, body: { error: sanitize(err.message, "Invalid request") }, log: false };
  // A list too long to act on in full (for example, more assignees than a page): refused, never a partial write.
  if (err instanceof ListTruncatedError) return { status: 422, body: { error: sanitize(err.message, "The list is too long to change here") }, log: false };
  if (err instanceof GateFailedError) return { status: 422, body: { error: err.message, gate: err.gate }, log: false };
  if (err instanceof ReauthRequired || e?.name === "ReauthRequired") {
    return { status: 401, body: { error: "Sign in with GitHub again", reauth: true }, log: false };
  }
  if (err instanceof RateLimitedError) {
    return { status: 429, body: { error: err.message }, retryAfterSec: err.retryAfterSec, log: false };
  }
  if (err instanceof GitHubRequestError) return mapGitHubStatus(err);
  if (err instanceof GraphQLRequestError) return mapGraphQL(err);
  if (err instanceof GraphQLWriteBlockedError) return { status: 500, body: { error: "Internal error" }, log: true };
  if (typeof e?.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500) {
    return { status: e.statusCode, body: { error: sanitize(e.message, "Invalid request") }, log: false };
  }
  return { status: 500, body: { error: "Internal error" }, log: true };
}

function mapGitHubStatus(err: GitHubRequestError): MappedError {
  const msg = sanitize(err.message);
  switch (err.status) {
    case 401:
      return { status: 401, body: { error: "Sign in with GitHub again", reauth: true }, log: false };
    case 403:
      if (err.retryAfterSec !== undefined) return { status: 429, body: { error: LIMITED }, retryAfterSec: err.retryAfterSec, log: false };
      return { status: 403, body: { error: msg }, log: false };
    case 405:
      return { status: 422, body: { error: msg }, log: false };
    case 404:
    case 409:
    case 422:
      return { status: err.status, body: { error: msg }, log: false };
    case 429:
      return { status: 429, body: { error: LIMITED }, retryAfterSec: err.retryAfterSec ?? 60, log: false };
    default:
      return { status: 502, body: { error: GITHUB_UNAVAILABLE }, log: false };
  }
}

function mapGraphQL(err: GraphQLRequestError): MappedError {
  const msg = sanitize(err.message);
  // A quota exhausted inside a GraphQL response arrives with HTTP 200, or as a 403 secondary limit (DESIGN.md 5.5).
  // githubGraphQL passes status 429 for these; the message check catches the rest.
  if (err.status === 429 || /secondary rate limit|rate limit/i.test(err.message)) {
    return { status: 429, body: { error: LIMITED }, retryAfterSec: 60, log: false };
  }
  if (err.type === "FORBIDDEN") return { status: 403, body: { error: msg }, log: false };
  if (err.type === "NOT_FOUND") return { status: 404, body: { error: msg }, log: false };
  if (err.status === 502 || err.status === 504) return { status: 502, body: { error: GITHUB_UNAVAILABLE }, log: false };
  return { status: 422, body: { error: msg }, log: false };
}
