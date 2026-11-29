// Test helpers for the Linear adapter. Not exported from index.ts. A fake endpoint answers each GraphQL operation from a
// queue and records every call, so tests can check which operations ran and with what variables.
// Operation names come from the first "query X" or "mutation X" in the document. An unnamed query is "?".

/** A fixed clock for webhook timestamps: 2026-11-29T12:00:00Z. */
export const NOW = Date.parse("2026-11-29T12:00:00Z");

export interface LinearCall {
  op: string;
  url: string;
  init: RequestInit | undefined;
  authorization: string | null;
  variables: Record<string, unknown> | undefined;
}

/** One answer. `body` is sent as JSON; `raw`, when set, is sent as the body text instead. */
export interface LinearReply {
  status?: number;
  body?: unknown;
  raw?: string;
}

/** A 200 answer with a data object. */
export function data(value: unknown, status = 200): LinearReply {
  return { status, body: { data: value } };
}

export function fakeLinear(replies: Record<string, LinearReply[]>): { fetch: typeof fetch; calls: LinearCall[] } {
  const calls: LinearCall[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const sent = JSON.parse(String(init?.body)) as { query: string; variables?: Record<string, unknown> };
    const op = /(?:query|mutation) (\w+)/.exec(sent.query)?.[1] ?? "?";
    calls.push({
      op,
      url: String(input),
      init,
      authorization: new Headers(init?.headers).get("authorization"),
      variables: sent.variables,
    });
    const reply = replies[op]?.shift();
    if (!reply) throw new Error(`unexpected ${op}`);
    return new Response(reply.raw ?? JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetchFn as unknown as typeof fetch, calls };
}

/** The error a promise rejects with. Fails the test when it resolves. */
export async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}
