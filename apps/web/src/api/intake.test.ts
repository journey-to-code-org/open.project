import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, REAUTH_EVENT } from "./client";
import { IntakeCheckError, listIntake, submitIntake } from "./intake";

type Call = { url: string; init: RequestInit };

/** Stubs fetch with one fixed response and records each request. */
function fakeFetch(status: number, body: unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

const BODY = { title: "Crash", answers: { summary: "Save fails" } };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("submitIntake", () => {
  it("posts the body as JSON to the encoded route, as the signed-in person, and returns the created issue", async () => {
    const calls = fakeFetch(201, { number: 3, url: "https://github.com/a/b/issues/3", skipped: { labels: [], projects: [] } });
    const created = await submitIntake("a b", "r/x", "bug", BODY);
    expect(created.number).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/repos/a%20b/r%2Fx/intake/bug");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.credentials).toBe("same-origin");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(BODY);
  });

  it("keeps the per-field errors of a 400", async () => {
    fakeFetch(400, { error: "Check the highlighted fields.", errors: { summary: "Too vague." } });
    const err = await submitIntake("a", "b", "bug", BODY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntakeCheckError);
    expect(err).toMatchObject({ status: 400, message: "Check the highlighted fields.", errors: { summary: "Too vague." } });
  });

  it("reports a 422 as an ApiError that carries its gate", async () => {
    fakeFetch(422, { error: "This repository is public.", gate: "visibility" });
    const err = await submitIntake("a", "b", "bug", BODY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, body: { gate: "visibility" } });
  });

  it("announces the sign-in banner on a 401", async () => {
    const events: string[] = [];
    vi.stubGlobal("dispatchEvent", (event: Event) => events.push(event.type));
    fakeFetch(401, { error: "Sign in again." });
    await expect(submitIntake("a", "b", "bug", BODY)).rejects.toMatchObject({ status: 401, body: { reauth: true } });
    expect(events).toEqual([REAUTH_EVENT]);
  });
});

describe("listIntake", () => {
  it("reads the encoded route", async () => {
    const calls = fakeFetch(200, { templates: [], skipped: [] });
    await expect(listIntake("a b", "r")).resolves.toEqual({ templates: [], skipped: [] });
    expect(calls[0]?.url).toBe("/api/repos/a%20b/r/intake");
  });
});
