// Linear webhook authenticity and parsing (ADR 0012, D-d and D-l). Linear sends a hex HMAC-SHA256 of the raw body in
// Linear-Signature. The signed body carries webhookTimestamp (epoch ms), which bounds how long a captured
// delivery can be replayed.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { InboundEvent, InboundKind } from "../types";
import { isRecord } from "./client";

/** Five minutes either side of now, in milliseconds. */
export const LINEAR_WEBHOOK_WINDOW_MS = 5 * 60 * 1000;

/**
 * True only when Linear-Signature is the HMAC of the raw body under this secret, and the signed webhookTimestamp is
 * within five minutes of now(). An empty secret, a missing header, malformed JSON or a missing timestamp all fail.
 */
export function verifyLinearWebhook(
  secret: string,
  now: () => number,
  headers: Record<string, string | undefined>,
  rawBody: string,
): boolean {
  if (!secret) return false;
  const presented = headers["linear-signature"];
  if (!presented) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody, "utf8").digest("hex"), "utf8");
  const actual = Buffer.from(presented, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
  // The body is authentic now, so its timestamp is too.
  const stamp = parseJson(rawBody)?.webhookTimestamp;
  if (typeof stamp !== "number" || !Number.isFinite(stamp)) return false;
  return Math.abs(now() - stamp) <= LINEAR_WEBHOOK_WINDOW_MS;
}

/**
 * The inbound event for an Issue create, an Issue update that changed the workflow state, or a Comment create. Null for anything else,
 * and for malformed JSON. The event carries ids only (D-d). Its eventKey comes from the signed body (E-linear-key).
 */
export function parseLinearWebhook(_headers: Record<string, string | undefined>, rawBody: string): InboundEvent | null {
  const body = parseJson(rawBody);
  if (!body) return null;
  // A new comment on an issue (D68). Only ids are kept; the job reads the text back on a syncComments route.
  if (body.type === "Comment") {
    if (body.action !== "create" || !isRecord(body.data)) return null;
    const commentId = body.data.id;
    const issueId = body.data.issueId;
    if (typeof commentId !== "string" || typeof issueId !== "string") return null;
    const author = body.data.userId ?? (isRecord(body.actor) ? body.actor.id : undefined);
    return { provider: "linear", kind: "commented", externalId: issueId, commentId, actorId: typeof author === "string" ? author : null, eventKey: sha256Hex(`linear|commented|${commentId}`) };
  }
  if (body.type !== "Issue") return null;
  const externalId = isRecord(body.data) ? body.data.id : undefined;
  if (typeof externalId !== "string") return null;

  const updatedFrom = isRecord(body.updatedFrom) ? body.updatedFrom : null;
  let kind: InboundKind;
  if (body.action === "create") {
    kind = "created";
  } else if (body.action === "update" && typeof updatedFrom?.stateId === "string") {
    kind = "status_changed";
  } else {
    return null;
  }

  const actor = isRecord(body.actor) ? body.actor.id : undefined;
  return {
    provider: "linear",
    kind,
    externalId,
    actorId: typeof actor === "string" ? actor : null,
    eventKey: eventKeyFor(rawBody),
  };
}

/**
 * The key for one delivery, from the raw body. Linear-Delivery is not covered by the signature, so keying on it let a
 * captured, validly signed body re-sent under a new header get a new key and be queued again (E-linear-key). The header
 * is ignored here. Same signed body, same key.
 */
function eventKeyFor(rawBody: string): string {
  return sha256Hex(`linear|${sha256Hex(rawBody)}`);
}

function parseJson(rawBody: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(rawBody);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
