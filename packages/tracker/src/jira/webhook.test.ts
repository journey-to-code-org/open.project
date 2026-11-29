import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseJiraWebhook, verifyJiraWebhook } from "./webhook";

const SECRET = "whsec-test-value";

function hmac(rawBody: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

const createdBody = JSON.stringify({
  webhookEvent: "jira:issue_created",
  timestamp: 1_700_000_000_000,
  user: { accountId: "acc-author" },
  issue: { id: 10042, key: "PHQ-12", fields: { summary: "Secret title" } },
});

function statusBody(changelogId: string, actor: Record<string, unknown> = { user: { accountId: "acc-mover" } }): string {
  return JSON.stringify({
    webhookEvent: "jira:issue_updated",
    timestamp: 1_700_000_100_000,
    ...actor,
    issue: { id: "10042", key: "PHQ-12" },
    changelog: { id: changelogId, items: [{ field: "status", fromString: "To Do", toString: "Done" }] },
  });
}

describe("verifyJiraWebhook", () => {
  it("passes a correct HMAC in x-hub-signature-256", () => {
    expect(verifyJiraWebhook(SECRET, { "x-hub-signature-256": hmac(createdBody) }, createdBody)).toBe(true);
  });

  it("fails an HMAC made with another secret", () => {
    expect(verifyJiraWebhook(SECRET, { "x-hub-signature-256": hmac(createdBody, "other") }, createdBody)).toBe(false);
  });

  it("fails when the body was changed after signing", () => {
    const tampered = createdBody.replace("PHQ-12", "PHQ-13");
    expect(verifyJiraWebhook(SECRET, { "x-hub-signature-256": hmac(createdBody) }, tampered)).toBe(false);
  });

  it("fails a bad HMAC even when the token header is correct: no fallback", () => {
    const headers = { "x-hub-signature-256": hmac(createdBody, "other"), "x-open-project-token": SECRET };
    expect(verifyJiraWebhook(SECRET, headers, createdBody)).toBe(false);
  });

  it("passes the token header alone when it matches the secret", () => {
    expect(verifyJiraWebhook(SECRET, { "x-open-project-token": SECRET }, createdBody)).toBe(true);
  });

  it("fails a token header that does not match, including one of another length", () => {
    expect(verifyJiraWebhook(SECRET, { "x-open-project-token": "nope" }, createdBody)).toBe(false);
    expect(verifyJiraWebhook(SECRET, { "x-open-project-token": `${SECRET}x` }, createdBody)).toBe(false);
  });

  it("refuses every webhook when the secret is empty", () => {
    expect(verifyJiraWebhook("", { "x-open-project-token": "" }, createdBody)).toBe(false);
    expect(verifyJiraWebhook("", { "x-hub-signature-256": hmac(createdBody, "") }, createdBody)).toBe(false);
  });

  it("fails when no authentication header is present", () => {
    expect(verifyJiraWebhook(SECRET, {}, createdBody)).toBe(false);
  });

  it("passes a sha256 HMAC sent in x-hub-signature (not -256)", () => {
    expect(verifyJiraWebhook(SECRET, { "x-hub-signature": hmac(createdBody) }, createdBody)).toBe(true);
  });

  it("fails a signature that lacks the sha256= prefix", () => {
    const bare = createHmac("sha256", SECRET).update(createdBody, "utf8").digest("hex");
    expect(verifyJiraWebhook(SECRET, { "x-hub-signature-256": bare }, createdBody)).toBe(false);
  });
});

describe("parseJiraWebhook", () => {
  it("reads a creation with the ids and the account that created it", () => {
    const event = parseJiraWebhook(createdBody);
    expect(event).toEqual({
      provider: "jira",
      kind: "created",
      externalId: "10042",
      actorId: "acc-author",
      eventKey: createHash("sha256").update("jira|created|10042|1700000000000").digest("hex"),
    });
  });

  it("reads a status change as status_changed", () => {
    expect(parseJiraWebhook(statusBody("501"))).toMatchObject({ kind: "status_changed", externalId: "10042" });
  });

  it("matches the field name case-insensitively", () => {
    const body = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      issue: { id: "10042" },
      changelog: { id: "7", items: [{ field: "Status" }] },
    });
    expect(parseJiraWebhook(body)?.kind).toBe("status_changed");
  });

  it("returns null for an update that changes no status", () => {
    const body = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      issue: { id: "10042" },
      changelog: { id: "8", items: [{ field: "summary", fromString: "a", toString: "b" }] },
    });
    expect(parseJiraWebhook(body)).toBeNull();
  });

  it("returns null for a comment event", () => {
    const body = JSON.stringify({ webhookEvent: "comment_created", issue: { id: "10042" }, comment: { body: "hi" } });
    expect(parseJiraWebhook(body)).toBeNull();
  });

  it("returns null for invalid JSON", () => {
    expect(parseJiraWebhook("{not json")).toBeNull();
  });

  it("returns null when the issue has no id", () => {
    expect(parseJiraWebhook(JSON.stringify({ webhookEvent: "jira:issue_created", issue: {} }))).toBeNull();
  });

  it("accepts a numeric issue id and stringifies it", () => {
    expect(parseJiraWebhook(createdBody)?.externalId).toBe("10042");
  });

  it("takes the actor from user, and from initiator when user has no accountId", () => {
    expect(parseJiraWebhook(statusBody("501", { user: { accountId: "acc-mover" } }))?.actorId).toBe("acc-mover");
    const viaInitiator = statusBody("501", { user: {}, initiator: { accountId: "acc-initiator" } });
    expect(parseJiraWebhook(viaInitiator)?.actorId).toBe("acc-initiator");
  });

  it("ignores an actor id that is not a string", () => {
    const body = JSON.stringify({
      webhookEvent: "jira:issue_created",
      user: { accountId: 42 },
      issue: { id: "10042" },
      timestamp: 1,
    });
    expect(parseJiraWebhook(body)?.actorId).toBeNull();
  });

  it("gives a redelivered body the same event key", () => {
    expect(parseJiraWebhook(statusBody("501"))?.eventKey).toBe(parseJiraWebhook(statusBody("501"))?.eventKey);
  });

  it("gives two status changes on one ticket different event keys", () => {
    const first = parseJiraWebhook(statusBody("501"));
    const second = parseJiraWebhook(statusBody("502"));
    expect(first?.eventKey).toMatch(/^[0-9a-f]{64}$/);
    expect(first?.eventKey).not.toBe(second?.eventKey);
  });

  it("falls back to a hash of the body when there is no changelog id or timestamp", () => {
    const withoutStamp = (id: string) =>
      JSON.stringify({ webhookEvent: "jira:issue_created", issue: { id: "10042", key: id } });
    const a = parseJiraWebhook(withoutStamp("PHQ-1"));
    expect(a?.eventKey).toBe(parseJiraWebhook(withoutStamp("PHQ-1"))?.eventKey);
    expect(a?.eventKey).not.toBe(parseJiraWebhook(withoutStamp("PHQ-2"))?.eventKey);
  });
});
