/**
 * GraphQL helpers: the read-only guard, paging, and mapping of GitHub's GraphQL errors to typed errors
 * (DESIGN.md 2.2, 5.5, critic 3 items 22-23).
 */
import { GitHubRequestError } from "./rest";
import { ListTruncatedError, NotFoundError, GraphQLWriteBlockedError, type GraphQLFn } from "./types";

/** A GraphQL error as GitHub reports it. mapGraphQLError turns these into typed errors. */
export class GraphQLRequestError extends Error {
  constructor(
    public type: string | null,
    message: string,
    public status: number | null,
  ) {
    super(message);
    this.name = "GraphQLRequestError";
  }
}

/**
 * The keyword that starts each top-level definition in a GraphQL document: "query", "mutation",
 * "subscription", "fragment", or "{" for an anonymous query. Comments, strings and block strings are
 * skipped, so a word inside a string or a comment never counts.
 */
export function definitionKeywords(source: string): string[] {
  const out: string[] = [];
  const n = source.length;
  let depth = 0;
  let expectKeyword = true;
  let i = 0;
  while (i < n) {
    const c = source[i] as string;
    if (c === "#") {
      const nl = source.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (c === '"') {
      if (source.startsWith('"""', i)) {
        const end = source.indexOf('"""', i + 3);
        i = end < 0 ? n : end + 3;
      } else {
        i++;
        while (i < n && source[i] !== '"') i += source[i] === "\\" ? 2 : 1;
        i++;
      }
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(source[j] as string)) j++;
      if (depth === 0 && expectKeyword) {
        out.push(source.slice(i, j));
        expectKeyword = false;
      }
      i = j;
      continue;
    }
    if (c === "{" || c === "(" || c === "[") {
      if (depth === 0 && expectKeyword && c === "{") {
        out.push("{");
        expectKeyword = false;
      }
      depth++;
    } else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0 && c === "}") expectKeyword = true;
    }
    i++;
  }
  return out;
}

/** True when the document contains anything other than queries and fragments. */
export function isReadOnlyDocument(source: string): boolean {
  return definitionKeywords(source).every((k) => k === "query" || k === "fragment" || k === "{");
}

/**
 * Wraps a GraphQLFn so that any document that is not a query is rejected before it is sent.
 * Installation identities go through this, so they are read-only by construction (DESIGN.md 2.2).
 */
export function guardReadOnly(gql: GraphQLFn): GraphQLFn {
  return (async (query: string, variables?: Record<string, unknown>) => {
    if (!isReadOnlyDocument(query)) {
      throw new GraphQLWriteBlockedError("This identity is read-only; a mutation was refused before it was sent");
    }
    return gql(query, variables);
  }) as GraphQLFn;
}

/** Maps one GitHub GraphQL error to the typed error the server maps to HTTP (DESIGN.md 5.5). */
export function mapGraphQLError(err: GraphQLRequestError): Error {
  const type = err.type ?? "";
  if (type === "NOT_FOUND") return new NotFoundError("GitHub resource");
  if (type === "FORBIDDEN") return new GitHubRequestError(403, "GitHub refused this request");
  if (type === "RATE_LIMITED" || /rate limit|secondary rate/i.test(err.message)) {
    // The reset time is not in the error body. GitHub's guidance without a retry-after header is to wait at least one
    // minute (docs.github.com, "Troubleshooting the REST API", rate limit errors).
    return new GitHubRequestError(429, "GitHub rate limit reached", 60);
  }
  if (err.status === 502 || err.status === 504 || type === "TIMEOUT") {
    return new GitHubRequestError(502, "GitHub is unavailable");
  }
  return new GitHubRequestError(422, sanitize(err.message));
}

/** Wraps a GraphQLFn so that GraphQLRequestError is thrown as the typed error from mapGraphQLError. */
export function mapGraphQLErrors(gql: GraphQLFn): GraphQLFn {
  return (async (query: string, variables?: Record<string, unknown>) => {
    try {
      return await gql(query, variables);
    } catch (err) {
      if (err instanceof GraphQLRequestError) throw mapGraphQLError(err);
      throw err;
    }
  }) as GraphQLFn;
}

/**
 * True for GitHub's "not found" answer, mapped (NotFoundError) or not (a GraphQLRequestError of type NOT_FOUND).
 * node(id:) answers a deleted or unreadable id with {node: null} plus a NOT_FOUND error, and Octokit throws
 * whenever errors are present, so the null node never reaches the gateway.
 */
export function isNotFound(err: unknown): boolean {
  return err instanceof NotFoundError || (err instanceof GraphQLRequestError && err.type === "NOT_FOUND");
}

/** Runs a node(id:) read and answers null when GitHub says the node is not found. Other errors pass through. */
export async function nullIfNotFound<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Keeps a GitHub message short and free of line breaks, for responses and logs. */
function sanitize(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 300) || "GitHub request failed";
}

export interface PageInfoLike {
  hasNextPage: boolean;
  endCursor: string | null;
}

/**
 * Pages a connection to completion, up to `max` nodes (default 10,000). If the cap is reached while
 * more pages remain, the result is cut at `max`. Use pageAllOrThrow when a partial list must not be used.
 */
export async function pageAll<T>(
  fetchPage: (after: string | null) => Promise<{ nodes: T[]; pageInfo: PageInfoLike }>,
  max = 10_000,
): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const page: { nodes: T[]; pageInfo: PageInfoLike } = await fetchPage(after);
    for (const node of page.nodes) {
      if (out.length >= max) return out;
      out.push(node);
    }
    if (out.length >= max || !page.pageInfo.hasNextPage) return out;
    const next: string | null = page.pageInfo.endCursor;
    if (!next || seen.has(next)) throw new Error("GitHub returned a page cursor that does not advance");
    seen.add(next);
    after = next;
  }
}

/** Like pageAll, but throws ListTruncatedError when more than `max` nodes exist. */
export async function pageAllOrThrow<T>(
  what: string,
  fetchPage: (after: string | null) => Promise<{ nodes: T[]; pageInfo: PageInfoLike }>,
  max: number,
): Promise<T[]> {
  const out = await pageAll(fetchPage, max + 1);
  if (out.length > max) throw new ListTruncatedError(what, max);
  return out;
}
