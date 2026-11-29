import type { IntakeResult, TrackerProvider, TrackerRuntime } from "@open-project/tracker";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { trackerWebhookRoutes } from "./tracker-webhooks";

/** A runtime that answers `result` and records every receive call. The route uses only receive and providers. */
function fakeRuntime(result: IntakeResult = "queued", providers: TrackerProvider[] = ["jira", "linear"]) {
  const receive = vi.fn(async (_provider: TrackerProvider, _headers: Record<string, string | undefined>, _rawBody: string): Promise<IntakeResult> => result);
  return { runtime: { providers, receive } as unknown as TrackerRuntime, receive };
}

async function appWith(tracker: TrackerRuntime | null) {
  const app = Fastify();
  await app.register(trackerWebhookRoutes, { tracker });
  return app;
}

const json = { "content-type": "application/json" };

describe("tracker webhook routes", () => {
  it("answers 404 'tracker not configured' when no tracker is set up", async () => {
    const app = await appWith(null);
    const r = await app.inject({ method: "POST", url: "/webhooks/jira", headers: json, payload: "{}" });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "tracker not configured" });
  });

  it("answers 404 for a provider with no adapter, without reaching the runtime", async () => {
    const { runtime, receive } = fakeRuntime("queued", ["linear"]);
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/jira", headers: json, payload: "{}" });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "tracker not configured" });
    expect(receive).not.toHaveBeenCalled();
  });

  const cases: Array<[IntakeResult, number, object]> = [
    ["unauthorized", 401, { error: "bad signature" }],
    ["invalid", 400, { error: "invalid json" }],
    ["unconfigured", 404, { error: "tracker not configured" }],
    ["queued", 202, { result: "queued" }],
    ["duplicate", 202, { result: "duplicate" }],
    ["ignored", 202, { result: "ignored" }],
  ];
  it.each(cases)("maps the runtime's %s answer to status %i", async (result, status, body) => {
    const { runtime, receive } = fakeRuntime(result);
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/linear", headers: json, payload: '{"action":"create"}' });
    expect(r.statusCode).toBe(status);
    expect(r.json()).toEqual(body);
    expect(receive.mock.calls[0]?.[0]).toBe("linear");
  });

  it("hands the body over exactly as sent, and the headers with lower-case names", async () => {
    const { runtime, receive } = fakeRuntime("queued");
    const app = await appWith(runtime);
    // Odd spacing is kept: the signature is computed over these exact bytes.
    const body = '{ "webhookEvent":  "jira:issue_created", "issue": {"id": "10001"} }';
    const r = await app.inject({
      method: "POST",
      url: "/webhooks/jira",
      headers: { ...json, "X-Hub-Signature-256": "sha256=abc" },
      payload: body,
    });
    expect(r.statusCode).toBe(202);
    expect(receive).toHaveBeenCalledOnce();
    const [provider, headers, raw] = receive.mock.calls[0]!;
    expect(provider).toBe("jira");
    expect(headers["x-hub-signature-256"]).toBe("sha256=abc");
    expect(raw).toBe(body);
  });

  it("refuses a body over 1 MB before the runtime sees it", async () => {
    const { runtime, receive } = fakeRuntime();
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/jira", headers: json, payload: "x".repeat(1024 * 1024 + 1) });
    expect(r.statusCode).toBe(413);
    expect(receive).not.toHaveBeenCalled();
  });

  it("refuses a body that is not sent as JSON", async () => {
    const { runtime, receive } = fakeRuntime();
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/jira", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "x=1" });
    expect(r.statusCode).toBe(415);
    expect(receive).not.toHaveBeenCalled();
  });
});

/** A bridge runtime that answers `outcome`, or throws it when it is an Error. */
function bridgeRuntime(outcome: IntakeResult | Error, providers: TrackerProvider[] = ["jira", "linear", "bridge"]) {
  const receive = vi.fn(async (_provider: TrackerProvider, _headers: Record<string, string | undefined>, _rawBody: string): Promise<IntakeResult> => {
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  return { runtime: { providers, receive } as unknown as TrackerRuntime, receive };
}

describe("bridge webhook route (B-b, the bridge protocol's status codes)", () => {
  const body = '{"event":"ticket.created","actor":{"id":"acc-1"},"ticket":{}}';

  it("answers 404 'tracker not configured' when there is no tracker, or the bridge is not set up", async () => {
    const none = await appWith(null);
    expect((await none.inject({ method: "POST", url: "/webhooks/bridge", headers: json, payload: body })).statusCode).toBe(404);

    const { runtime, receive } = bridgeRuntime("processed", ["jira"]);
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/bridge", headers: json, payload: body });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "tracker not configured" });
    expect(receive).not.toHaveBeenCalled();
  });

  it.each([
    ["processed", 200, { result: "processed" }],
    ["ignored", 200, { result: "processed" }],
    ["unauthorized", 401, { error: "bad signature" }],
    ["invalid", 400, { error: "invalid body" }],
    ["unconfigured", 404, { error: "tracker not configured" }],
  ] as Array<[IntakeResult, number, object]>)("maps the runtime's %s answer to status %i", async (result, status, expected) => {
    const { runtime, receive } = bridgeRuntime(result);
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/bridge", headers: json, payload: body });
    expect(r.statusCode).toBe(status);
    expect(r.json()).toEqual(expected);
    expect(receive.mock.calls[0]?.[0]).toBe("bridge");
  });

  it("answers 503 with a fixed message when handling throws, and never echoes the error", async () => {
    const { runtime } = bridgeRuntime(new Error("GitHub said: Secret launch plan"));
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/bridge", headers: json, payload: body });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: "processing failed, send again" });
    expect(r.body).not.toContain("Secret launch plan");
  });

  it("answers 400 for a body that is not JSON, and the runtime never sees it", async () => {
    const { runtime, receive } = bridgeRuntime("processed");
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/bridge", headers: json, payload: "{not json" });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "invalid body" });
    expect(receive).not.toHaveBeenCalled();
  });

  it("hands the exact body and the signature header, with a lower-case name, to the runtime", async () => {
    const { runtime, receive } = bridgeRuntime("processed");
    const app = await appWith(runtime);
    const r = await app.inject({
      method: "POST",
      url: "/webhooks/bridge",
      headers: { ...json, "X-Open-Project-Signature": "sha256=abc" },
      payload: body,
    });
    expect(r.statusCode).toBe(200);
    const [provider, headers, raw] = receive.mock.calls[0]!;
    expect(provider).toBe("bridge");
    expect(headers["x-open-project-signature"]).toBe("sha256=abc");
    expect(raw).toBe(body);
  });

  it("refuses a body over 1 MB before the runtime sees it", async () => {
    const { runtime, receive } = bridgeRuntime("processed");
    const app = await appWith(runtime);
    const r = await app.inject({ method: "POST", url: "/webhooks/bridge", headers: json, payload: "x".repeat(1024 * 1024 + 1) });
    expect(r.statusCode).toBe(413);
    expect(receive).not.toHaveBeenCalled();
  });

  it("refuses a body that is not sent as JSON", async () => {
    const { runtime, receive } = bridgeRuntime("processed");
    const app = await appWith(runtime);
    const r = await app.inject({
      method: "POST",
      url: "/webhooks/bridge",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "event=ticket.created",
    });
    expect(r.statusCode).toBe(415);
    expect(receive).not.toHaveBeenCalled();
  });
});
