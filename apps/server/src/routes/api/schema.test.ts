// Generated route checks (DESIGN.md 10.4 and rule 14). Every route registered under /api is listed through
// buildApp's onRoute hook, so a route added later is covered without editing this file:
//   1. without a session, every route answers 401 (sign-in is checked before the body is read);
//   2. with a session, every route that declares a body schema answers 400 for a body that fails it, and the
//      error names the body (so the 400 does not come from a path parameter);
//   3. a body schema with required keys or minProperties refuses an empty object.
// Fastify's validator removes unknown keys (removeAdditional) rather than failing on them, so an unknown key
// alone is not a failing body; a non-object body and a missing required key are.
// The fake GitHub port is used throughout; no request reaches a handler, so nothing calls GitHub.
import { MemoryStore } from "@open-project/store";
import type { RouteOptions } from "fastify";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";

interface BodySchema {
  type?: unknown;
  required?: unknown[];
  minProperties?: number;
}

interface ListedRoute {
  method: string;
  url: string;
  body: BodySchema | null;
}

/** A value for each path parameter that passes its fragment: owner, repo, number, and node-like ids. */
function sampleParam(name: string): string {
  if (name === "owner") return "acme";
  if (name === "repo") return "widgets";
  if (name === "number") return "1";
  // 64 lowercase letters pass $node, the automation id pattern and the chat channel id pattern alike.
  return "a".repeat(64);
}

function fillPath(url: string): string {
  return url.replace(/:([A-Za-z0-9_]+)/g, (_m, name: string) => sampleParam(name));
}

async function setup() {
  const routes: ListedRoute[] = [];
  const store = new MemoryStore();
  const app = await buildApp({
    store,
    github: createFakeGitHubPort(),
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
    // Every route is called once per test; the per-user limiter must not turn a 400 into a 429.
    apiLimits: { mutationsPerMinute: 10_000, readsPerMinute: 10_000 },
    onRoute: (r: RouteOptions) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const method of methods) {
        if (method === "HEAD" || method === "OPTIONS") continue;
        if (!r.url.startsWith("/api/")) continue;
        const body = (r.schema as { body?: BodySchema } | undefined)?.body ?? null;
        routes.push({ method, url: r.url, body });
      }
    },
  });
  await app.ready();
  const sid = await store.createSession(7, 60_000);
  return { app, routes, cookie: app.signCookie(sid) };
}

async function send(app: Awaited<ReturnType<typeof setup>>["app"], r: ListedRoute, cookie: string, payload: string) {
  const res = await app.inject({
    method: r.method as "POST",
    url: fillPath(r.url),
    cookies: { op_sid: cookie },
    headers: { "content-type": "application/json" },
    payload,
  });
  let error = "";
  try {
    error = String((res.json() as { error?: unknown }).error ?? "");
  } catch {
    error = res.body.slice(0, 80);
  }
  return { status: res.statusCode, error };
}

describe("API route schemas (generated from the registered routes)", () => {
  it("lists the API routes, including routes with body schemas", async () => {
    const { app, routes } = await setup();
    // The platform's own routes are always present; the domain modules add the rest.
    expect(routes.some((r) => r.url === "/api/me")).toBe(true);
    expect(routes.some((r) => r.url === "/api/events")).toBe(true);
    expect(routes.filter((r) => r.body).length).toBeGreaterThanOrEqual(3);
    await app.close();
  });

  it("every route answers 401 without a session", async () => {
    const { app, routes } = await setup();
    const wrong: string[] = [];
    for (const r of routes) {
      const mutating = r.method !== "GET";
      const res = await app.inject({
        method: r.method as "GET",
        url: fillPath(r.url),
        ...(mutating ? { headers: { "content-type": "application/json" }, payload: "{}" } : {}),
      });
      if (res.statusCode !== 401) wrong.push(`${r.method} ${r.url} -> ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
    await app.close();
  });

  it("every route with a body schema answers 400 for a body that is not an object, naming the body", async () => {
    const { app, routes, cookie } = await setup();
    const withBody = routes.filter((r) => r.body);
    expect(withBody.length).toBeGreaterThan(0);
    const wrong: string[] = [];
    for (const r of withBody) {
      for (const payload of ["[1,2,3]", '"text"', "42"]) {
        const { status, error } = await send(app, r, cookie, payload);
        if (status !== 400 || !/^body\b/.test(error)) wrong.push(`${r.method} ${r.url} ${payload} -> ${status} ${error.slice(0, 80)}`);
      }
    }
    expect(wrong).toEqual([]);
    await app.close();
  });

  it("every body schema with required keys or minProperties answers 400 for an empty object", async () => {
    const { app, routes, cookie } = await setup();
    const strict = routes.filter((r) => r.body && ((Array.isArray(r.body.required) && r.body.required.length > 0) || (r.body.minProperties ?? 0) > 0));
    expect(strict.length).toBeGreaterThan(0);
    const wrong: string[] = [];
    for (const r of strict) {
      const { status, error } = await send(app, r, cookie, "{}");
      if (status !== 400 || !/^body\b/.test(error)) wrong.push(`${r.method} ${r.url} -> ${status} ${error.slice(0, 80)}`);
    }
    expect(wrong).toEqual([]);
    await app.close();
  });

  it("every body schema is an object schema that refuses additional properties (DESIGN.md 5.0)", async () => {
    const { app, routes } = await setup();
    const wrong = routes
      .filter((r) => r.body)
      .filter((r) => {
        const b = r.body as BodySchema & { additionalProperties?: unknown; oneOf?: unknown[]; anyOf?: unknown[] };
        if (b.type !== "object") return true;
        if (b.additionalProperties === false) return false;
        // A union of object branches is accepted when every branch refuses additional properties.
        const branches = (b.oneOf ?? b.anyOf) as Array<{ additionalProperties?: unknown }> | undefined;
        return !(branches && branches.length > 0 && branches.every((x) => x.additionalProperties === false));
      })
      .map((r) => `${r.method} ${r.url}`);
    expect(wrong).toEqual([]);
    await app.close();
  });
});
