import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, REAUTH_EVENT, path, request } from "./client";

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: () => Response) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("path", () => {
  it("URL-encodes every parameter value", () => {
    expect(path("/api/owners/:owner/projects/:number", { owner: "a b/c", number: 7 })).toBe("/api/owners/a%20b%2Fc/projects/7");
  });

  it("encodes node ids that contain reserved characters", () => {
    expect(path("/api/projects/:id", { id: "PVT_a=b+c" })).toBe("/api/projects/PVT_a%3Db%2Bc");
  });

  it("throws when a parameter is missing", () => {
    expect(() => path("/api/projects/:id/items/:itemId", { id: "PVT_1" })).toThrow("missing route parameter: itemId");
  });

  it("leaves a template with no parameters unchanged", () => {
    expect(path("/api/me", {})).toBe("/api/me");
  });
});

describe("request", () => {
  it("sends a GET with no body and no content type", async () => {
    const calls = fakeFetch(() => json(200, { login: "mikey" }));
    const me = await request<{ login: string }>("GET", "/api/me");
    expect(me).toEqual({ login: "mikey" });
    expect(calls[0]!.url).toBe("/api/me");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();
    expect(calls[0]!.init.headers).toBeUndefined();
  });

  it("sends a JSON content type and a JSON body on a mutation", async () => {
    const calls = fakeFetch(() => json(201, { id: "PVTI_1" }));
    await request("POST", "/api/projects/PVT_1/drafts", { title: "Plan", body: "" });
    const init = calls[0]!.init;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(init.body).toBe(JSON.stringify({ title: "Plan", body: "" }));
  });

  it("sends an empty JSON object on a body-less mutation so the content type is still valid JSON", async () => {
    const calls = fakeFetch(() => new Response(null, { status: 204 }));
    await request("POST", "/api/projects/PVT_1/items/PVTI_1/archive");
    expect(calls[0]!.init.headers).toEqual({ "content-type": "application/json" });
    expect(calls[0]!.init.body).toBe("{}");
  });

  it("returns undefined for a 204 without parsing a body", async () => {
    fakeFetch(() => new Response(null, { status: 204 }));
    await expect(request("DELETE", "/api/projects/PVT_1/items/PVTI_1")).resolves.toBeUndefined();
  });

  it("returns the parsed body for a 200", async () => {
    fakeFetch(() => json(200, { projects: [], installed: false }));
    await expect(request("GET", "/api/owners/acme/projects")).resolves.toEqual({ projects: [], installed: false });
  });

  it("throws an ApiError carrying status, message and body fields on a 409", async () => {
    fakeFetch(() => json(409, { error: "The assignee list changed. Reload and try again." }));
    const err = await request("PUT", "/api/projects/PVT_1/items/PVTI_1/assignees", { assigneeIds: [], expectedAssigneeIds: [] }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    const apiError = err as ApiError;
    expect(apiError.name).toBe("ApiError");
    expect(apiError.status).toBe(409);
    expect(apiError.message).toBe("The assignee list changed. Reload and try again.");
    expect(apiError.body).toEqual({ error: "The assignee list changed. Reload and try again.", reauth: undefined, gate: undefined });
  });

  it("carries the failing gate id on a 422", async () => {
    fakeFetch(() => json(422, { error: "Merge is blocked: the head is not staging", gate: "release-head" }));
    const err = (await request("POST", "/api/repos/a/b/pulls/3/merge", {}).catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(422);
    expect(err.body.gate).toBe("release-head");
  });

  it("keeps the per-field messages of a 400 on the error body", async () => {
    fakeFetch(() => json(400, { error: "Check the highlighted fields.", errors: { summary: "Too vague." } }));
    const err = (await request("POST", "/api/x").catch((e: unknown) => e)) as ApiError;
    expect(err.body.errors).toEqual({ summary: "Too vague." });
  });

  it("leaves the field messages out when the body's errors are not a map of messages", async () => {
    fakeFetch(() => json(400, { error: "Bad.", errors: ["not", "a", "map"] }));
    const err = (await request("POST", "/api/x").catch((e: unknown) => e)) as ApiError;
    expect(err.body.errors).toBeUndefined();
  });

  it("marks a reauth response and announces it on window", async () => {
    fakeFetch(() => json(401, { error: "Sign in with GitHub again", reauth: true }));
    const dispatched: Event[] = [];
    vi.stubGlobal("dispatchEvent", (event: Event) => {
      dispatched.push(event);
      return true;
    });
    const err = (await request("GET", "/api/me").catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(401);
    expect(err.body.reauth).toBe(true);
    expect(dispatched.map((event) => event.type)).toEqual([REAUTH_EVENT]);
  });

  it("treats a 401 without the reauth flag as a lost session and announces it", async () => {
    // requireUser answers an expired or revoked session with 401 {error} and no reauth field.
    fakeFetch(() => json(401, { error: "Sign in with GitHub" }));
    const dispatched: Event[] = [];
    vi.stubGlobal("dispatchEvent", (event: Event) => {
      dispatched.push(event);
      return true;
    });
    const err = (await request("GET", "/api/owners/acme/projects").catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(401);
    expect(err.body.reauth).toBe(true);
    expect(dispatched.map((event) => event.type)).toEqual([REAUTH_EVENT]);
  });

  it("does not announce a reauth for an ordinary error", async () => {
    fakeFetch(() => json(404, { error: "Project not found" }));
    const dispatched: Event[] = [];
    vi.stubGlobal("dispatchEvent", (event: Event) => {
      dispatched.push(event);
      return true;
    });
    const err = (await request("GET", "/api/projects/PVT_missing").catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(404);
    expect(err.body.reauth).toBeUndefined();
    expect(dispatched).toHaveLength(0);
  });

  it("falls back to the status text when the error body is not JSON", async () => {
    fakeFetch(() => new Response("<html>upstream</html>", { status: 502, statusText: "Bad Gateway" }));
    const err = (await request("GET", "/api/projects/PVT_1").catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(502);
    expect(err.message).toBe("Bad Gateway");
    expect(err.body).toEqual({ error: undefined, reauth: undefined, gate: undefined });
  });
});
