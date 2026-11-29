// One meaning for "the linked GitHub account cannot see or write this" (ADR 0003). Creation, status writes and the outbound
// sink all use it, so they agree on what a 403 or 404 means.
import { GitHubRequestError, NotFoundError, type RepoGateConfig } from "@open-project/core";

/**
 * True for a read or write the linked person may not make: the item is gone or not theirs to see. That is a NotFoundError,
 * a 404, or a 403 with no retry-after. A 403 that carries a retry-after is a secondary rate limit. It is transient, so it
 * is not "no access": the caller lets it propagate and the outbox retries it (R3-access).
 */
export function isNoAccess(err: unknown): boolean {
  if (err instanceof NotFoundError) return true;
  if (!(err instanceof GitHubRequestError)) return false;
  if (err.status === 404) return true;
  return err.status === 403 && err.retryAfterSec === undefined;
}

/**
 * True when the linked person's GitHub sign-in no longer works: a ReauthRequired from the token refresh, or a GitHub 401
 * (R5-reauth). Callers ask the person to sign in again and do not retry, since a retry cannot succeed.
 */
export function isReauthError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ((err as { name?: unknown }).name === "ReauthRequired") return true;
  return (err as { status?: unknown }).status === 401;
}

/**
 * The repository's automation gate, matched by name without regard to case, or undefined when there is none. A null
 * repository (a draft) has no gate. Creation, status writes and the outbound sink all check it (R5-gate).
 */
export function gateFor(gates: RepoGateConfig[], repository: string | null): RepoGateConfig | undefined {
  if (repository === null) return undefined;
  const wanted = repository.toLowerCase();
  return gates.find((gate) => gate.repository.toLowerCase() === wanted);
}
