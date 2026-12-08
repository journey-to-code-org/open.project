// Jira webhook authenticity and parsing (ADR 0012, D-d and D-l). The body is read only for ids and the kind of
// change: no titles, descriptions or names leave this file.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { InboundEvent, InboundKind } from "../types";
import { asRecord, idString, stringOrNull, type JsonRecord } from "./json";

const SIGNATURE_HEADERS = ["x-hub-signature-256", "x-hub-signature"] as const;
const TOKEN_HEADER = "x-open-project-token";

/**
 * A signature header, when one is sent, decides alone: a bad signature never falls back to the token header. The
 * token header is read only when no signature header is present (Jira Automation's custom headers). Headers are
 * already lower-cased by the caller.
 */
export function verifyJiraWebhook(secret: string, headers: Record<string, string | undefined>, rawBody: string): boolean {
  if (secret === "") return false;
  const signatures = SIGNATURE_HEADERS.map((name) => headers[name]).filter(
    (value): value is string => value !== undefined,
  );
  if (signatures.length > 0) {
    const expected = `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
    return signatures.every((value) => constantTimeEqual(value, expected));
  }
  const token = headers[TOKEN_HEADER];
  return token !== undefined && constantTimeEqual(token, secret);
}

/** Compares two strings in constant time. Unequal lengths fail first, since timingSafeEqual needs equal buffers. */
function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The inbound event for a verified body, or null when open.project does not act on it. Issue creation, status changes
 * and new comments count. The event key is stable for one delivery, so a redelivery is recognised as a duplicate.
 */
export function parseJiraWebhook(rawBody: string): InboundEvent | null {
  const record = asRecord(parseJson(rawBody));
  if (!record) return null;
  const webhookEvent = record.webhookEvent;
  // A new comment on a ticket (D68). Only its ids are kept; the text is read back by the job, on a syncComments route.
  if (webhookEvent === "comment_created") {
    const issueId = idString(asRecord(record.issue)?.id);
    const comment = asRecord(record.comment);
    const commentId = idString(comment?.id);
    if (issueId === null || commentId === null) return null;
    return {
      provider: "jira",
      kind: "commented",
      externalId: issueId,
      commentId,
      actorId: idString(asRecord(comment?.author)?.accountId) ?? actorAccountId(record),
      eventKey: sha256Hex(`jira|commented|${issueId}|${commentId}`),
    };
  }
  if (webhookEvent !== "jira:issue_created" && webhookEvent !== "jira:issue_updated") return null;
  const externalId = idString(asRecord(record.issue)?.id);
  if (externalId === null) return null;

  const changelog = asRecord(record.changelog);
  let kind: InboundKind = "created";
  if (webhookEvent === "jira:issue_updated") {
    if (!hasStatusChange(changelog)) return null;
    kind = "status_changed";
  }

  // One change has one changelog id. Creation has none, so it uses the timestamp. Without either, the body's own hash.
  const basis = idString(changelog?.id) ?? idString(record.timestamp) ?? sha256Hex(rawBody);
  return {
    provider: "jira",
    kind,
    externalId,
    actorId: actorAccountId(record),
    eventKey: sha256Hex(`jira|${kind}|${externalId}|${basis}`),
  };
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody) as unknown;
  } catch {
    return null;
  }
}

function hasStatusChange(changelog: JsonRecord | null): boolean {
  const items = changelog?.items;
  if (!Array.isArray(items)) return false;
  return items.some((item) => {
    const field = asRecord(item)?.field;
    return typeof field === "string" && field.toLowerCase() === "status";
  });
}

/** The account that acted: the webhook's user, else its initiator. Only non-empty strings count. */
function actorAccountId(record: JsonRecord): string | null {
  for (const holder of [record.user, record.initiator]) {
    const accountId = stringOrNull(asRecord(holder)?.accountId);
    if (accountId) return accountId;
  }
  return null;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
