import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseBridgeWebhook, verifyBridgeWebhook } from "./webhook";

const SECRET = "s3cret-for-tests";
const TICKET = {
  id: "bridge-7",
  key: "OPS-7",
  url: "https://tool.example.com/t/7",
  project: "ops",
  summary: "Fix login",
  description: "Steps to reproduce.",
  creator: { id: "acc-1", name: "Ada" },
};
const BASE = { event: "ticket.created", eventId: "evt-1", actor: { id: "acc-1", name: "Ada" }, ticket: TICKET };

/** A body: the base envelope with root fields and ticket fields replaced. An undefined field is left out. */
function body(root: Record<string, unknown> = {}, ticket: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...BASE, ...root, ticket: { ...TICKET, ...ticket } });
}

function sign(raw: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;
}

function eventOf(raw: string) {
  const parsed = parseBridgeWebhook(raw);
  if (parsed.kind !== "event") throw new Error(`expected an event, got ${parsed.kind}`);
  return parsed.event;
}

describe("verifyBridgeWebhook", () => {
  it("accepts the signature of this exact body", () => {
    const raw = body();
    expect(verifyBridgeWebhook(SECRET, { "x-open-project-signature": sign(raw) }, raw)).toBe(true);
  });

  it("accepts the same hex in upper case", () => {
    const raw = body();
    expect(verifyBridgeWebhook(SECRET, { "x-open-project-signature": sign(raw).toUpperCase().replace("SHA256", "sha256") }, raw)).toBe(true);
  });

  it("refuses a signature made for another body, another secret, or a truncated value", () => {
    const raw = body();
    expect(verifyBridgeWebhook(SECRET, { "x-open-project-signature": sign(body({}, { summary: "Other" })) }, raw)).toBe(false);
    expect(verifyBridgeWebhook(SECRET, { "x-open-project-signature": sign(raw, "another") }, raw)).toBe(false);
    expect(verifyBridgeWebhook(SECRET, { "x-open-project-signature": sign(raw).slice(0, 20) }, raw)).toBe(false);
  });

  it("refuses a missing header, and the bare hex without the sha256= prefix", () => {
    const raw = body();
    expect(verifyBridgeWebhook(SECRET, {}, raw)).toBe(false);
    expect(verifyBridgeWebhook(SECRET, { "x-open-project-signature": sign(raw).slice("sha256=".length) }, raw)).toBe(false);
  });

  it("always refuses when the secret is empty, even for a signature made with the empty secret", () => {
    const raw = body();
    expect(verifyBridgeWebhook("", { "x-open-project-signature": sign(raw, "") }, raw)).toBe(false);
  });
});

describe("parseBridgeWebhook: a created event", () => {
  it("reads the ids, the event key from eventId, and the ticket as the webhook carried it", () => {
    const event = eventOf(body());
    expect(event).toEqual({
      provider: "bridge",
      kind: "created",
      externalId: "bridge-7",
      actorId: "acc-1",
      eventKey: "bridge|evt-1",
      ticket: {
        id: "bridge-7",
        key: "OPS-7",
        url: "https://tool.example.com/t/7",
        projectKey: "OPS",
        summary: "Fix login",
        description: "Steps to reproduce.",
        issueType: null,
        labels: [],
        statusName: "",
        category: "todo",
        creatorId: "acc-1",
        creatorName: "Ada",
      },
    });
  });

  it("uses the body's hash for the event key when eventId is absent or empty", () => {
    const raw = body({ eventId: undefined });
    expect(eventOf(raw).eventKey).toBe(`bridge|${createHash("sha256").update(raw, "utf8").digest("hex")}`);
    expect(eventOf(body({ eventId: "" })).eventKey.startsWith("bridge|")).toBe(true);
    expect(eventOf(body({ eventId: "" })).eventKey).not.toBe("bridge|");
  });

  it("takes the optional fields when they are sent, and reads null as absent", () => {
    const event = eventOf(body({}, { description: null, type: "Bug", labels: ["ops", "urgent"], status: "Backlog", category: "todo" }));
    expect(event.ticket).toMatchObject({ description: "", issueType: "Bug", labels: ["ops", "urgent"], statusName: "Backlog" });
    expect(eventOf(body({}, { labels: null })).ticket?.labels).toEqual([]);
  });

  it("uses the category sent for a created ticket, and todo when it is left out", () => {
    expect(eventOf(body({}, { category: "in_progress" })).ticket?.category).toBe("in_progress");
    expect(eventOf(body({}, { category: undefined })).ticket?.category).toBe("todo");
  });

  it("refuses a created event without a creator, or with a creator that has no id", () => {
    expect(parseBridgeWebhook(body({}, { creator: undefined })).kind).toBe("invalid");
    expect(parseBridgeWebhook(body({}, { creator: { name: "Ada" } })).kind).toBe("invalid");
    expect(parseBridgeWebhook(body({}, { creator: { id: "   " } })).kind).toBe("invalid");
  });

  it("keeps the creator's name, and counts an empty description as none", () => {
    const event = eventOf(body({}, { creator: { id: "acc-1" }, description: "" }));
    expect(event.ticket).toMatchObject({ creatorId: "acc-1", creatorName: null, description: "" });
  });
});

describe("parseBridgeWebhook: a status change", () => {
  it("needs a category, and reads the one sent", () => {
    const raw = body({ event: "ticket.status_changed" }, { category: "done", status: "Done" });
    expect(eventOf(raw)).toMatchObject({ kind: "status_changed", externalId: "bridge-7", ticket: { category: "done", statusName: "Done" } });
    expect(parseBridgeWebhook(body({ event: "ticket.status_changed" }, { category: undefined })).kind).toBe("invalid");
  });

  it("does not need a creator", () => {
    const raw = body({ event: "ticket.status_changed" }, { creator: undefined, category: "in_progress" });
    expect(eventOf(raw).ticket).toMatchObject({ creatorId: null, creatorName: null, category: "in_progress" });
  });

  it("accepts a creator with no id, but refuses a blank one", () => {
    const named = body({ event: "ticket.status_changed" }, { creator: { name: "Ada" }, category: "done" });
    expect(eventOf(named).ticket).toMatchObject({ creatorId: null, creatorName: "Ada" });
    expect(parseBridgeWebhook(body({ event: "ticket.status_changed" }, { creator: { id: " ", name: "Ada" }, category: "done" })).kind).toBe(
      "invalid",
    );
  });
});

describe("parseBridgeWebhook: which bodies are ignored, and which are invalid", () => {
  it("ignores an event name open.project does not use, when the body is valid", () => {
    expect(parseBridgeWebhook(body({ event: "ticket.updated" }))).toEqual({ kind: "ignored" });
  });

  it("answers invalid for an unknown event with a broken body", () => {
    expect(parseBridgeWebhook(body({ event: "ticket.updated" }, { url: "ftp://tool.example.com/t/7" })).kind).toBe("invalid");
  });

  it.each([
    ["not JSON", "{not json"],
    ["a JSON array", "[]"],
    ["a JSON number", "42"],
    ["JSON null", "null"],
    ["an event that is not a string", body({ event: 7 })],
    ["no actor", body({ actor: undefined })],
    ["an actor id that is blank", body({ actor: { id: " " } })],
    ["an actor id that is not a string", body({ actor: { id: 12 } })],
    ["an actor id over 200 characters", body({ actor: { id: "a".repeat(201) } })],
    ["no ticket", JSON.stringify({ event: "ticket.created", actor: { id: "acc-1" } })],
    ["a ticket id that is blank", body({}, { id: "" })],
    ["no key", body({}, { key: undefined })],
    ["no url", body({}, { url: undefined })],
    ["an ftp url", body({}, { url: "ftp://tool.example.com/t/7" })],
    ["a javascript url", body({}, { url: "javascript:alert(1)" })],
    ["a url that does not parse", body({}, { url: "not a url" })],
    ["no project", body({}, { project: undefined })],
    ["a project with a space", body({}, { project: "ops board" })],
    ["a project with a dot", body({}, { project: "ops.board" })],
    ["a project of 65 characters", body({}, { project: "a".repeat(65) })],
    ["no summary", body({}, { summary: undefined })],
    ["a summary over 1000 characters", body({}, { summary: "x".repeat(1001) })],
    ["a description over 60000 characters", body({}, { description: "x".repeat(60_001) })],
    ["a type that is not a string", body({}, { type: 3 })],
    ["more than 50 labels", body({}, { labels: Array.from({ length: 51 }, (_, n) => `l${n}`) })],
    ["a label that is not a string", body({}, { labels: ["ok", 5] })],
    ["labels that are not an array", body({}, { labels: "ops" })],
    ["a status that is not a string", body({}, { status: ["Done"] })],
    ["a category outside the three values", body({ event: "ticket.status_changed" }, { category: "blocked" })],
    ["an eventId over 200 characters", body({ eventId: "e".repeat(201) })],
    ["an eventId that is not a string", body({ eventId: 9 })],
  ])("answers invalid for %s", (_label, raw) => {
    expect(parseBridgeWebhook(raw).kind).toBe("invalid");
  });

  it("accepts the largest sizes the protocol allows", () => {
    expect(parseBridgeWebhook(body({ eventId: "e".repeat(200) })).kind).toBe("event");
    expect(parseBridgeWebhook(body({}, { summary: "x".repeat(1000) })).kind).toBe("event");
    expect(parseBridgeWebhook(body({}, { description: "x".repeat(60_000) })).kind).toBe("event");
    expect(parseBridgeWebhook(body({}, { project: "a".repeat(64) })).kind).toBe("event");
    expect(parseBridgeWebhook(body({}, { labels: Array.from({ length: 50 }, (_, n) => `l${n}`) })).kind).toBe("event");
  });

  it("counts a summary in characters, not UTF-16 units", () => {
    expect(parseBridgeWebhook(body({}, { summary: "😀".repeat(1000) })).kind).toBe("event");
    expect(parseBridgeWebhook(body({}, { summary: "😀".repeat(1001) })).kind).toBe("invalid");
  });

  it("accepts an empty summary, and then the title falls back to the key downstream", () => {
    expect(eventOf(body({}, { summary: "" })).ticket?.summary).toBe("");
  });

  it("upper-cases the project, which the routes match on", () => {
    expect(eventOf(body({}, { project: "ops_1-x" })).ticket?.projectKey).toBe("OPS_1-X");
  });
});
