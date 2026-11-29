import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { TrackerError, type TransitionContext } from "../types";
import { createBridgeAdapter } from "./index";

const SECRET = "s3cret-for-tests";
const OUT_URL = "https://hooks.example.com/open-project";
const CONTEXT: TransitionContext = {
  reason: "closed",
  github: { kind: "issue", number: 7, url: "https://github.com/acme/widgets/issues/7" },
};

/** A fetch that records each request body and answers with the status given. */
function fetchRecording(status = 200) {
  const bodies: string[] = [];
  const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(null, { status });
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, bodies, calls: fetchFn };
}

function sign(raw: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;
}

const VALID_BODY = JSON.stringify({
  event: "ticket.created",
  actor: { id: "acc-1" },
  ticket: {
    id: "bridge-7",
    key: "OPS-7",
    url: "https://tool.example.com/t/7",
    project: "ops",
    summary: "Fix login",
    creator: { id: "acc-1" },
  },
});

describe("createBridgeAdapter", () => {
  it("is the bridge provider, which the sink must not read back", () => {
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, recording().fetchFn);
    expect(adapter.provider).toBe("bridge");
    expect(adapter.canRead).toBe(false);
  });

  it("refuses an outbound URL that is not https at creation, so a bad URL fails at boot", () => {
    expect(() => createBridgeAdapter({ secret: SECRET, outboundUrl: "http://hooks.example.com/x" }, recording().fetchFn)).toThrow(
      "the bridge outbound URL must use https",
    );
  });

  it("answers no ticket when asked to read one, and makes no request to do so", async () => {
    const { fetchFn, calls } = recording();
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, fetchFn);
    expect(await adapter.getTicket("bridge-7")).toBeNull();
    expect(calls).not.toHaveBeenCalled();
  });

  it("verifies the signature with its secret, and refuses everything when the secret is empty", () => {
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, recording().fetchFn);
    expect(adapter.verifyWebhook({ "x-open-project-signature": sign(VALID_BODY) }, VALID_BODY)).toBe(true);
    expect(adapter.verifyWebhook({ "x-open-project-signature": sign(VALID_BODY, "other") }, VALID_BODY)).toBe(false);

    const unset = createBridgeAdapter({ secret: "", outboundUrl: OUT_URL }, recording().fetchFn);
    expect(unset.verifyWebhook({ "x-open-project-signature": sign(VALID_BODY, "") }, VALID_BODY)).toBe(false);
  });

  it("parses a valid body to an event with the ticket, and to null for an ignored or invalid body", () => {
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, recording().fetchFn);
    expect(adapter.parseWebhook({}, VALID_BODY)).toMatchObject({ provider: "bridge", kind: "created", externalId: "bridge-7", actorId: "acc-1" });
    expect(adapter.parseWebhook({}, JSON.stringify({ ...JSON.parse(VALID_BODY), event: "ticket.other" }))).toBeNull();
    expect(adapter.parseWebhook({}, "{bad")).toBeNull();
  });

  it("selfAccountId is null: the bridge has no account of its own to recognise", async () => {
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, recording().fetchFn);
    expect(await adapter.selfAccountId()).toBeNull();
  });
});

describe("the bridge's outbound messages", () => {
  it("moveToCategory posts ticket.category with its reason and the GitHub item, and answers changed", async () => {
    const { fetchFn, bodies } = recording();
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, fetchFn);

    expect(await adapter.moveToCategory("bridge-7", "done", CONTEXT)).toBe("changed");

    expect(JSON.parse(bodies[0] ?? "")).toEqual({
      event: "ticket.category",
      ticket: { id: "bridge-7" },
      category: "done",
      reason: "closed",
      github: { kind: "issue", number: 7, url: "https://github.com/acme/widgets/issues/7" },
    });
  });

  it("moveToCategory refuses to send a category without its GitHub context, and sends nothing", async () => {
    const { fetchFn, calls } = recording();
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, fetchFn);

    const failure = await adapter.moveToCategory("bridge-7", "done").catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(TrackerError);
    expect(calls).not.toHaveBeenCalled();
  });

  it("comment posts ticket.comment with the text only", async () => {
    const { fetchFn, bodies } = recording();
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, fetchFn);

    await adapter.comment("bridge-7", "Created on GitHub: https://github.com/acme/widgets/issues/7");

    expect(JSON.parse(bodies[0] ?? "")).toEqual({
      event: "ticket.comment",
      ticket: { id: "bridge-7" },
      text: "Created on GitHub: https://github.com/acme/widgets/issues/7",
    });
  });

  it("addRemoteLink posts ticket.link with the URL and the title, and no other field", async () => {
    const { fetchFn, bodies } = recording();
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, fetchFn);

    await adapter.addRemoteLink("bridge-7", {
      globalId: "open.project:I_1",
      url: "https://github.com/acme/widgets/issues/7",
      title: "GitHub issue #7",
    });

    expect(JSON.parse(bodies[0] ?? "")).toEqual({
      event: "ticket.link",
      ticket: { id: "bridge-7" },
      url: "https://github.com/acme/widgets/issues/7",
      title: "GitHub issue #7",
    });
  });

  it("a non-2xx answer throws a TrackerError with that status", async () => {
    const adapter = createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, recording(503).fetchFn);
    const failure = await adapter.comment("bridge-7", "hello").catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(TrackerError);
    expect(failure).toMatchObject({ status: 503 });
  });
});

function recording(status = 200) {
  return fetchRecording(status);
}
