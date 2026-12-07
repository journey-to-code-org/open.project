// Test helpers shared by the core and server test suites. Not exported from index.ts; other packages import
// them as "@open-project/core/testing" (the package's "./testing" export).
// fakeGql and fakeRest are working fakes: they answer from queues and record every call.
// createFakeGateways returns gateways whose unstubbed methods throw "not implemented", so a test
// that reaches an unexpected gateway fails loudly.
import type { ActingGateways } from "./gateways";
import type { GraphQLFn } from "./types";
import type { RestFn, RestResponse } from "./rest";

export interface FakeGqlCall {
  op: string;
  vars: Record<string, unknown> | undefined;
}

/**
 * Answers each operation from `responses[OperationName]`, in order. Operation names come from the
 * first `query X` or `mutation X` in the document. An operation with no queued answer throws.
 */
export function fakeGql(responses: Record<string, unknown[]>): { fn: GraphQLFn; calls: FakeGqlCall[] } {
  const calls: FakeGqlCall[] = [];
  const fn = (async (query: string, vars?: Record<string, unknown>) => {
    const op = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "?";
    calls.push({ op, vars });
    const queue = responses[op];
    if (!queue?.length) throw new Error(`unexpected ${op}`);
    return queue.shift();
  }) as GraphQLFn;
  return { fn, calls };
}

export interface FakeRestCall {
  route: string;
  params: Record<string, unknown> | undefined;
}

/**
 * Answers each REST route ("METHOD /path") from `responses[route]`, in order. Unqueued routes throw.
 * Responses default to status 200 and no headers.
 */
export function fakeRest(responses: Record<string, Partial<RestResponse<unknown>>[]>): { fn: RestFn; calls: FakeRestCall[] } {
  const calls: FakeRestCall[] = [];
  const fn = (async (route: string, params?: Record<string, unknown>) => {
    calls.push({ route, params });
    const queue = responses[route];
    if (!queue?.length) throw new Error(`unexpected REST ${route}`);
    const next = queue.shift()!;
    return { status: next.status ?? 200, data: next.data, headers: next.headers ?? {} };
  }) as RestFn;
  return { fn, calls };
}

/** A gateway whose every method throws "not implemented: <gateway>.<method>". */
function unstubbed<T>(name: string): T {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        // Let the object pass through `await` untouched.
        if (prop === "then") return undefined;
        return () => {
          throw new Error(`not implemented: ${name}.${String(prop)}`);
        };
      },
    },
  ) as T;
}

/**
 * Acting gateways for tests. Pass real or hand-written gateways in `overrides` for the members a
 * test exercises. Everything else throws when called.
 */
export function createFakeGateways(overrides: Partial<ActingGateways> = {}): ActingGateways {
  return {
    projects: overrides.projects ?? unstubbed("ProjectGateway"),
    repos: overrides.repos ?? unstubbed("RepoGateway"),
    issues: overrides.issues ?? unstubbed("IssueGateway"),
    pulls: overrides.pulls ?? unstubbed("PullGateway"),
    discussions: overrides.discussions ?? unstubbed("DiscussionGateway"),
    access: overrides.access ?? unstubbed("AccessGateway"),
    notifications: overrides.notifications ?? unstubbed("NotificationGateway"),
    account: overrides.account ?? unstubbed("AccountGateway"),
    comments: overrides.comments ?? unstubbed("CommentGateway"),
    rest: overrides.rest ?? fakeRest({}).fn,
  };
}
