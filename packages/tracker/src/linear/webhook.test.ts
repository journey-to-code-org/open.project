// Linear webhook authenticity and parsing (ADR 0012, D-d and D-l). Expected values are computed here with node:crypto,
// independently of the implementation.
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LINEAR_WEBHOOK_WINDOW_MS, parseLinearWebhook, verifyLinearWebhook } from "./webhook";
import { NOW } from "./testing";

const secret = "lin_wh_test_secret";
const now = () => NOW;

function hmac(key: string, body: string): string {
  return createHmac("sha256", key).update(body).digest("hex");
}

function issueBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action: "create",
    type: "Issue",
    data: { id: "issue-uuid-1", identifier: "ENG-12" },
    actor: { id: "actor-1" },
    webhookTimestamp: NOW,
    ...overrides,
  });
}

function signed(body: string, key = secret): Record<string, string> {
  return { "linear-signature": hmac(key, body) };
}

describe("verifyLinearWebhook", () => {
  it("passes a good signature with a fresh timestamp", () => {
    const body = issueBody();
    expect(verifyLinearWebhook(secret, now, signed(body), body)).toBe(true);
  });

  it("fails a wrong signature", () => {
    const body = issueBody();
    expect(verifyLinearWebhook(secret, now, signed(body, "another-secret"), body)).toBe(false);
  });

  it("fails a signature of the wrong length without throwing", () => {
    const body = issueBody();
    expect(verifyLinearWebhook(secret, now, { "linear-signature": "abc" }, body)).toBe(false);
  });

  it("fails a stale timestamp of six minutes", () => {
    const body = issueBody({ webhookTimestamp: NOW - 6 * 60 * 1000 });
    expect(verifyLinearWebhook(secret, now, signed(body), body)).toBe(false);
  });

  it("accepts a timestamp exactly at the five minute window, either side", () => {
    const past = issueBody({ webhookTimestamp: NOW - LINEAR_WEBHOOK_WINDOW_MS });
    const future = issueBody({ webhookTimestamp: NOW + LINEAR_WEBHOOK_WINDOW_MS });
    expect(verifyLinearWebhook(secret, now, signed(past), past)).toBe(true);
    expect(verifyLinearWebhook(secret, now, signed(future), future)).toBe(true);
  });

  it("fails a timestamp six minutes in the future", () => {
    const body = issueBody({ webhookTimestamp: NOW + 6 * 60 * 1000 });
    expect(verifyLinearWebhook(secret, now, signed(body), body)).toBe(false);
  });

  it("fails a missing signature header", () => {
    const body = issueBody();
    expect(verifyLinearWebhook(secret, now, {}, body)).toBe(false);
    expect(verifyLinearWebhook(secret, now, { "linear-signature": "" }, body)).toBe(false);
  });

  it("fails every webhook when the secret is empty, even one signed with an empty key", () => {
    const body = issueBody();
    expect(verifyLinearWebhook("", now, signed(body, ""), body)).toBe(false);
    expect(verifyLinearWebhook("", now, signed(body), body)).toBe(false);
  });

  it("fails a correct signature on a body with no timestamp", () => {
    const body = JSON.stringify({ action: "create", type: "Issue", data: { id: "x" } });
    expect(verifyLinearWebhook(secret, now, signed(body), body)).toBe(false);
  });

  it("fails a non-numeric timestamp", () => {
    const body = issueBody({ webhookTimestamp: String(NOW) });
    expect(verifyLinearWebhook(secret, now, signed(body), body)).toBe(false);
  });

  it("fails a correctly signed body that is not JSON", () => {
    const body = "not json {";
    expect(verifyLinearWebhook(secret, now, signed(body), body)).toBe(false);
  });
});

describe("parseLinearWebhook", () => {
  it("gives created for an Issue create", () => {
    expect(parseLinearWebhook({}, issueBody())).toEqual({
      provider: "linear",
      kind: "created",
      externalId: "issue-uuid-1",
      actorId: "actor-1",
      eventKey: expect.any(String),
    });
  });

  it("gives status_changed for an Issue update whose updatedFrom has a stateId", () => {
    const body = issueBody({ action: "update", updatedFrom: { stateId: "state-old", title: "x" } });
    expect(parseLinearWebhook({}, body)).toMatchObject({ kind: "status_changed", externalId: "issue-uuid-1" });
  });

  it("gives null for an update that did not change the state", () => {
    const body = issueBody({ action: "update", updatedFrom: { title: "old title" } });
    expect(parseLinearWebhook({}, body)).toBeNull();
    expect(parseLinearWebhook({}, issueBody({ action: "update" }))).toBeNull();
  });

  it("gives null for a Comment, whatever the action", () => {
    expect(parseLinearWebhook({}, issueBody({ type: "Comment" }))).toBeNull();
  });

  it("gives null for an unknown action, a missing data id or malformed JSON", () => {
    expect(parseLinearWebhook({}, issueBody({ action: "remove" }))).toBeNull();
    expect(parseLinearWebhook({}, issueBody({ data: { id: 12 } }))).toBeNull();
    expect(parseLinearWebhook({}, "[1, 2]")).toBeNull();
    expect(parseLinearWebhook({}, "{")).toBeNull();
  });

  it("gives a null actorId when the payload names no actor id", () => {
    expect(parseLinearWebhook({}, issueBody({ actor: undefined }))?.actorId).toBeNull();
    expect(parseLinearWebhook({}, issueBody({ actor: { id: 7 } }))?.actorId).toBeNull();
  });

  it("keys the eventKey on the signed body, not the delivery header: a re-sent body keeps its key", () => {
    const body = issueBody();
    const expected = createHash("sha256")
      .update(`linear|${createHash("sha256").update(body).digest("hex")}`)
      .digest("hex");
    expect(parseLinearWebhook({ "linear-delivery": "delivery-a" }, body)?.eventKey).toBe(expected);
    expect(parseLinearWebhook({ "linear-delivery": "delivery-b" }, body)?.eventKey).toBe(expected);
  });

  it("gives a different eventKey for a different body, even under the same delivery header", () => {
    const headers = { "linear-delivery": "delivery-123" };
    const first = parseLinearWebhook(headers, issueBody());
    const second = parseLinearWebhook(headers, issueBody({ webhookTimestamp: NOW + 1 }));
    expect(second?.eventKey).not.toBe(first?.eventKey);
  });

  it("ignores the delivery header, so a missing, empty or present header all give the body's key", () => {
    const body = issueBody();
    const expected = createHash("sha256")
      .update(`linear|${createHash("sha256").update(body).digest("hex")}`)
      .digest("hex");
    expect(parseLinearWebhook({}, body)?.eventKey).toBe(expected);
    expect(parseLinearWebhook({ "linear-delivery": "" }, body)?.eventKey).toBe(expected);
    expect(parseLinearWebhook({ "linear-delivery": "delivery-1" }, body)?.eventKey).toBe(expected);
    expect(parseLinearWebhook({}, issueBody({ data: { id: "other" } }))?.eventKey).not.toBe(expected);
  });
});
