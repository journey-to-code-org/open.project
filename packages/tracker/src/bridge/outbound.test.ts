import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TrackerError } from "../types";
import { checkBridgeOutboundUrl, postBridgeMessage, type BridgeMessage } from "./outbound";

const SECRET = "s3cret-for-tests";
const URL_OUT = "https://hooks.example.com/open-project/abc-token";
const MESSAGE: BridgeMessage = { event: "ticket.comment", ticket: { id: "bridge-7" }, text: "Created on GitHub: https://github.com/acme/widgets/issues/7" };

interface Captured {
  url: string;
  init: RequestInit;
}

/** A fetch that records each request and answers with the response given. */
function fetchAnswering(response: () => Response | Promise<Response>, captured: Captured[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    return response();
  }) as unknown as typeof fetch;
}

function sign(raw: string): string {
  return `sha256=${createHmac("sha256", SECRET).update(raw, "utf8").digest("hex")}`;
}

describe("postBridgeMessage: the request", () => {
  it("posts the message as JSON, with the event in a header and a signature over the exact body", async () => {
    const captured: Captured[] = [];
    await postBridgeMessage(fetchAnswering(() => new Response(null, { status: 204 }), captured), { secret: SECRET, outboundUrl: URL_OUT }, MESSAGE);

    const [request] = captured;
    expect(request?.url).toBe(URL_OUT);
    expect(request?.init.method).toBe("POST");
    expect(request?.init.redirect).toBe("manual");
    expect(request?.init.signal).toBeInstanceOf(AbortSignal);
    expect(request?.init.body).toBe(JSON.stringify(MESSAGE));
    const headers = request?.init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-open-project-event"]).toBe("ticket.comment");
    expect(headers["x-open-project-signature"]).toBe(sign(JSON.stringify(MESSAGE)));
  });

  it.each([200, 201, 204, 299])("counts a %i answer as delivered", async (status) => {
    await expect(
      postBridgeMessage(fetchAnswering(() => new Response(null, { status })), { secret: SECRET, outboundUrl: URL_OUT }, MESSAGE),
    ).resolves.toBeUndefined();
  });
});

describe("postBridgeMessage: failures", () => {
  it("throws a TrackerError with the status for a 500, and the message names no body, URL or secret", async () => {
    const failure = await postBridgeMessage(
      fetchAnswering(() => new Response("tool says: Secret launch plan", { status: 500 })),
      { secret: SECRET, outboundUrl: URL_OUT },
      MESSAGE,
    ).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(TrackerError);
    expect(failure).toMatchObject({ status: 500 });
    const text = String((failure as Error).message);
    expect(text).toBe("bridge ticket.comment was refused");
    expect(text).not.toMatch(/Secret launch plan|hooks\.example\.com|s3cret/);
  });

  it("does not follow a redirect: a 302 is a refusal with that status", async () => {
    const failure = await postBridgeMessage(
      fetchAnswering(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } })),
      { secret: SECRET, outboundUrl: URL_OUT },
      MESSAGE,
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ status: 302 });
  });

  it("throws a TrackerError with no status when the request cannot be made, and does not echo the failure's text", async () => {
    const failure = await postBridgeMessage(
      fetchAnswering(() => {
        throw new Error(`connect ECONNREFUSED ${URL_OUT}`);
      }),
      { secret: SECRET, outboundUrl: URL_OUT },
      MESSAGE,
    ).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(TrackerError);
    expect(failure).toMatchObject({ status: null });
    expect(String((failure as Error).message)).not.toContain("hooks.example.com");
  });
});

describe("checkBridgeOutboundUrl", () => {
  it.each([
    ["an https URL", "https://hooks.example.com/open-project"],
    ["http on localhost, for tests", "http://localhost:8787/hook"],
    ["http on 127.0.0.1, for tests", "http://127.0.0.1:9/hook"],
  ])("accepts %s", (_label, url) => {
    expect(checkBridgeOutboundUrl(url)).toBe(url);
  });

  it("returns the URL trimmed", () => {
    expect(checkBridgeOutboundUrl("  https://hooks.example.com/x  ")).toBe("https://hooks.example.com/x");
  });

  it.each([
    ["plain http to a real host", "http://hooks.example.com/open-project"],
    ["a file URL", "file:///etc/passwd"],
    ["a URL that does not parse", "hooks.example.com/open-project"],
    ["an empty value", ""],
  ])("refuses %s, and the message does not repeat the URL", (_label, url) => {
    let thrown: unknown;
    try {
      checkBridgeOutboundUrl(url);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).not.toContain(url.trim() || "never");
  });
});
