// Linear's GraphQL transport (ADR 0012). One endpoint. The API key goes in Authorization raw, without "Bearer",
// because Linear takes API keys that way. Errors carry an HTTP status at most: never the response text, the GraphQL
// error messages or the key, since any of them can name a ticket.
import { TrackerError } from "../types";

export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const REQUEST_TIMEOUT_MS = 15_000;

/** What one answer came to: its data object, or Linear's "not found" for the entity it looked up. */
const NOT_FOUND = Symbol("linear not found");
type Answer = Record<string, unknown> | typeof NOT_FOUND;

/** Runs one GraphQL document as the integration account and returns its data object. Throws TrackerError. */
export async function linearRequest<T>(
  fetchFn: typeof fetch,
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const answer = await send(fetchFn, apiKey, query, variables);
  if (answer === NOT_FOUND) throw new TrackerError("Linear returned an error", null);
  return answer as T;
}

/**
 * Runs the lookup of one entity by id. Resolves with the data object, or with null when Linear says the entity was not
 * found. Linear declares issue(id:) non-null, so a missing issue can come back as data null plus an error, not as
 * data {issue: null} (E-linear-notfound). Only that answer counts as not found. Every other failure throws.
 */
export async function linearLookup<T>(
  fetchFn: typeof fetch,
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T | null> {
  const answer = await send(fetchFn, apiKey, query, variables);
  return answer === NOT_FOUND ? null : (answer as T);
}

async function send(
  fetchFn: typeof fetch,
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<Answer> {
  let res: Response;
  try {
    res = await fetchFn(LINEAR_GRAPHQL_URL, {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      // The key travels in a header, so a redirect must not carry it to another host.
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw transportError(err, "Linear request failed");
  }
  if (!res.ok) {
    // The body is not read: an error page can echo the request.
    await res.body?.cancel().catch(() => undefined);
    throw new TrackerError("Linear request failed", res.status);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch (err) {
    throw transportError(err, "Linear returned an invalid response");
  }
  // GraphQL can answer with errors and partial data. Only a missing data object is a failure here: the callers
  // check each mutation's success flag, so a partial answer cannot be mistaken for a completed write.
  if (!isRecord(payload)) throw new TrackerError("Linear returned an error", null);
  const data = payload.data;
  if (isRecord(data)) return data;
  if ((data === null || data === undefined) && reportsNotFound(payload.errors)) return NOT_FOUND;
  throw new TrackerError("Linear returned an error", null);
}

const NOT_FOUND_MESSAGE = /not found/i;

/**
 * True when one of the GraphQL errors says "not found". The message is matched here and nowhere else: it is not kept,
 * returned, thrown or logged.
 */
function reportsNotFound(errors: unknown): boolean {
  if (!Array.isArray(errors)) return false;
  return errors.some((error: unknown) => {
    const message = isRecord(error) ? error.message : undefined;
    return typeof message === "string" && NOT_FOUND_MESSAGE.test(message);
  });
}

/** A fixed message. Fetch and JSON errors can name the host or the body, so the cause is dropped. */
function transportError(err: unknown, message: string): TrackerError {
  const timedOut = (err as { name?: string } | null)?.name === "TimeoutError";
  return new TrackerError(timedOut ? "Linear request timed out" : message, null);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
