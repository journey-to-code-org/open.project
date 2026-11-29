import { describe, expect, it, vi } from "vitest";
import { GitHubRequestError } from "./rest";
import {
  GraphQLRequestError,
  definitionKeywords,
  guardReadOnly,
  isReadOnlyDocument,
  mapGraphQLError,
  mapGraphQLErrors,
  pageAll,
  pageAllOrThrow,
} from "./graphql";
import { GraphQLWriteBlockedError, ListTruncatedError, NotFoundError, type GraphQLFn } from "./types";

describe("guardReadOnly", () => {
  const passing = vi.fn(async () => ({ ok: true }));
  const gql = passing as unknown as GraphQLFn;
  const guarded = guardReadOnly(gql);

  it("passes queries, fragments and anonymous queries through", async () => {
    passing.mockClear();
    await guarded("query Q { viewer { id } }", { a: 1 });
    await guarded("{ viewer { id } }");
    await guarded("fragment F on Viewer { id }\nquery Q { viewer { ...F } }");
    expect(passing).toHaveBeenCalledTimes(3);
    expect(passing.mock.calls[0]).toEqual(["query Q { viewer { id } }", { a: 1 }]);
  });

  it("refuses a mutation, a mutation after a fragment, and a subscription before sending", async () => {
    passing.mockClear();
    await expect(guarded("mutation M($id: ID!) { deleteProjectV2Item(input: { itemId: $id }) { clientMutationId } }")).rejects.toBeInstanceOf(
      GraphQLWriteBlockedError,
    );
    await expect(guarded("fragment F on Viewer { id }\nmutation M { addAssignees { id } }")).rejects.toBeInstanceOf(GraphQLWriteBlockedError);
    await expect(guarded("subscription S { x }")).rejects.toBeInstanceOf(GraphQLWriteBlockedError);
    expect(passing).not.toHaveBeenCalled();
  });

  it("ignores the words mutation and subscription inside strings, block strings and comments", async () => {
    passing.mockClear();
    await guarded('# mutation in a comment\nquery Q { search(query: "mutation M { x }") { id } }');
    await guarded('query Q { x(note: """ mutation """) { id } }');
    expect(passing).toHaveBeenCalledTimes(2);
  });

  it("reports the keyword that starts each definition", () => {
    expect(definitionKeywords("query A($x: Int = 1) { a } fragment B on C { b } mutation D { d }")).toEqual(["query", "fragment", "mutation"]);
    expect(isReadOnlyDocument("{ a }")).toBe(true);
    expect(isReadOnlyDocument("mutation { a }")).toBe(false);
  });
});

describe("mapGraphQLError", () => {
  const err = (type: string | null, message: string, status: number | null = null) => new GraphQLRequestError(type, message, status);

  it("maps GitHub error types to typed errors", () => {
    expect(mapGraphQLError(err("NOT_FOUND", "gone"))).toBeInstanceOf(NotFoundError);
    expect(mapGraphQLError(err("FORBIDDEN", "no"))).toMatchObject({ status: 403 });
    expect(mapGraphQLError(err("RATE_LIMITED", "slow down"))).toMatchObject({ status: 429, retryAfterSec: 60 });
    expect(mapGraphQLError(err(null, "You have exceeded a secondary rate limit"))).toMatchObject({ status: 429 });
    expect(mapGraphQLError(err(null, "timed out", 504))).toMatchObject({ status: 502 });
    expect(mapGraphQLError(err("UNPROCESSABLE", "Field 'x' is bad\nline two  "))).toMatchObject({
      status: 422,
      message: "Field 'x' is bad line two",
    });
    expect(mapGraphQLError(err("FORBIDDEN", "x"))).toBeInstanceOf(GitHubRequestError);
  });

  it("maps errors thrown by a wrapped GraphQLFn and leaves other errors alone", async () => {
    const failing = (async () => {
      throw err("NOT_FOUND", "gone");
    }) as unknown as GraphQLFn;
    await expect(mapGraphQLErrors(failing)("query Q { a }")).rejects.toBeInstanceOf(NotFoundError);
    const other = (async () => {
      throw new TypeError("boom");
    }) as unknown as GraphQLFn;
    await expect(mapGraphQLErrors(other)("query Q { a }")).rejects.toBeInstanceOf(TypeError);
  });
});

describe("pageAll and pageAllOrThrow", () => {
  const pages: Record<string, { nodes: number[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }> = {
    "": { nodes: [1, 2], pageInfo: { hasNextPage: true, endCursor: "a" } },
    a: { nodes: [3], pageInfo: { hasNextPage: true, endCursor: "b" } },
    b: { nodes: [4], pageInfo: { hasNextPage: false, endCursor: null } },
  };
  const fetchPage = vi.fn(async (after: string | null) => pages[after ?? ""] as (typeof pages)[string]);

  it("collects every page in order", async () => {
    fetchPage.mockClear();
    expect(await pageAll(fetchPage)).toEqual([1, 2, 3, 4]);
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([null, "a", "b"]);
  });

  it("stops at the cap and does not fetch pages past it", async () => {
    fetchPage.mockClear();
    expect(await pageAll(fetchPage, 3)).toEqual([1, 2, 3]);
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([null, "a"]);
  });

  it("throws when a cursor does not advance, instead of looping forever", async () => {
    const stuck = vi.fn(async () => ({ nodes: [1], pageInfo: { hasNextPage: true, endCursor: "same" } }));
    await expect(pageAll(stuck)).rejects.toThrow(/does not advance/);
    expect(stuck).toHaveBeenCalledTimes(2);
  });

  it("refuses a list with more nodes than the cap, and accepts one that fits exactly", async () => {
    await expect(pageAllOrThrow("Things", fetchPage, 3)).rejects.toBeInstanceOf(ListTruncatedError);
    expect(await pageAllOrThrow("Things", fetchPage, 4)).toEqual([1, 2, 3, 4]);
  });
});
