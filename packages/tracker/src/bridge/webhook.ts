// The generic bridge's inbound side (ADR 0012, B-a, B-b): the signature check and the body's validation. The body carries
// the ticket's content. That content is used in the request and never stored or logged, so nothing here logs it.
//
// Wire protocol, inbound (the docs copy this text; keep it in step with the code):
//   INBOUND: POST /webhooks/bridge. Content-Type application/json. Header X-Open-Project-Signature: sha256=<hex>, the HMAC-SHA256
//   of the raw body with BRIDGE_SECRET, compared in constant time. Body:
//     {
//       "event": "ticket.created" | "ticket.status_changed",
//       "eventId": "optional string, at most 200 characters",
//       "actor": { "id": "string", "name": "optional string" },
//       "ticket": {
//         "id": "string, required: the tool's id for the ticket",
//         "key": "string, required: a human key such as PHQ-12 or ASANA-7",
//         "url": "string, required: an http or https link to the ticket",
//         "project": "string, required: matches a route's project (letters, digits, _ and -, at most 64)",
//         "summary": "string, required, at most 1000 characters",
//         "description": "optional plain text, at most 60000 characters",
//         "type": "optional string",
//         "labels": "optional array of at most 50 strings",
//         "status": "optional string: the status name",
//         "category": "todo | in_progress | done, required for ticket.status_changed",
//         "creator": { "id": "string, required for ticket.created", "name": "optional string" }
//       }
//     }
//   Responses: 200 {result: "processed"} after handling (including policy refusals, which post a comment and do nothing else);
//   400 {error: "invalid body"} for a body that fails validation; 401 {error: "bad signature"}; 404 {error: "tracker not configured"}
//   when the bridge is not enabled; 503 {error: "processing failed, send again"} when handling throws.
//   Unknown event names: 200 {result: "processed"} with no effect (a sender may send events we do not use).
//
// Reading of the protocol here: an optional field that is null counts as absent. An empty eventId counts as absent, so the
// hash of the body stands for the delivery. The actor id is capped at 200 characters, as the ids are; the protocol names no
// limit for it. Lengths are counted in characters (code points).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ExternalTicket, InboundEvent, InboundKind, StatusCategory } from "../types";

const SIGNATURE_HEADER = "x-open-project-signature";
const ID_MAX = 200;
const EVENT_ID_MAX = 200;
const KEY_MAX = 200;
const URL_MAX = 2000;
const SUMMARY_MAX = 1000;
const DESCRIPTION_MAX = 60_000;
const LABELS_MAX = 50;
const PROJECT = /^[A-Za-z0-9_-]{1,64}$/;
const CATEGORIES = new Set<string>(["todo", "in_progress", "done"]);
const EVENT_KINDS = new Map<string, InboundKind>([
  ["ticket.created", "created"],
  ["ticket.status_changed", "status_changed"],
]);

/** What a body means: an event to handle, an event name open.project does not use, or a body it cannot use. */
export type BridgeParse = { kind: "event"; event: InboundEvent } | { kind: "ignored" } | { kind: "invalid" };

/**
 * True only for the signature of this exact body. A missing or empty secret, or a missing header, is always false.
 * Headers arrive lower-cased, and the hex is compared in lower case.
 */
export function verifyBridgeWebhook(secret: string, headers: Record<string, string | undefined>, rawBody: string): boolean {
  if (secret === "") return false;
  const signature = headers[SIGNATURE_HEADER];
  if (signature === undefined) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
  return constantTimeEqual(signature.trim().toLowerCase(), expected);
}

/**
 * Validates one body and turns it into an inbound event. Every field the protocol names is checked: types, required
 * fields, lengths, the URL scheme and the category values. The event name is read after the body is valid, so an
 * unknown event with a valid body is "ignored", and the same event with a broken body is "invalid".
 */
export function parseBridgeWebhook(rawBody: string): BridgeParse {
  try {
    return parseBody(rawBody);
  } catch (err) {
    if (err instanceof Invalid) return { kind: "invalid" };
    throw err;
  }
}

function parseBody(rawBody: string): BridgeParse {
  const body = objectOf(parseJson(rawBody)) ?? invalid();
  const eventName = typeof body.event === "string" ? body.event : invalid();
  const eventId = optionalText(body.eventId, EVENT_ID_MAX) || null;

  const actor = objectOf(body.actor) ?? invalid();
  const actorId = requiredText(actor.id, ID_MAX);
  optionalText(actor.name);

  const record = objectOf(body.ticket) ?? invalid();
  const ticketId = requiredText(record.id, ID_MAX);
  const key = requiredText(record.key, KEY_MAX);
  const url = httpUrl(record.url);
  const project = projectOf(record.project);
  const summary = boundedText(record.summary, SUMMARY_MAX);
  const description = optionalText(record.description, DESCRIPTION_MAX) ?? "";
  const type = optionalText(record.type);
  const labels = labelsOf(record.labels);
  const status = optionalText(record.status) ?? "";
  const creator = creatorOf(record.creator);

  const kind = EVENT_KINDS.get(eventName);
  // A status change must say its category. A creation may leave it out: a new ticket is in its first category.
  const category = categoryOf(record.category, kind === "status_changed");
  if (kind === "created" && (creator === null || creator.id === null)) invalid();
  if (kind === undefined) return { kind: "ignored" };

  const ticket: ExternalTicket = {
    id: ticketId,
    key,
    url,
    projectKey: project.toUpperCase(),
    summary,
    description,
    issueType: type,
    labels,
    statusName: status,
    category,
    creatorId: creator?.id ?? null,
    creatorName: creator?.name ?? null,
  };
  return {
    kind: "event",
    event: {
      provider: "bridge",
      kind,
      externalId: ticketId,
      actorId,
      eventKey: `bridge|${eventId ?? sha256Hex(rawBody)}`,
      ticket,
    },
  };
}

/** Thrown inside the parser for any body it cannot use; parseBridgeWebhook turns it into "invalid". */
class Invalid extends Error {}

function invalid(): never {
  throw new Invalid();
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody) as unknown;
  } catch {
    return invalid();
  }
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function fits(text: string, max: number): boolean {
  return Array.from(text).length <= max;
}

/** A required string that is not blank after trimming, within the limit. Returned trimmed. */
function requiredText(value: unknown, max: number): string {
  if (typeof value !== "string") return invalid();
  const text = value.trim();
  if (text === "" || !fits(text, max)) return invalid();
  return text;
}

/** A required string within the limit. It may be empty; returned as sent. */
function boundedText(value: unknown, max: number): string {
  if (typeof value !== "string" || !fits(value, max)) return invalid();
  return value;
}

/** An optional string: absent or null gives null, anything else must be a string within the limit. */
function optionalText(value: unknown, max = Number.POSITIVE_INFINITY): string | null {
  if (value === undefined || value === null) return null;
  return boundedText(value, max);
}

/** An http or https link within the limit. Returned as sent. */
function httpUrl(value: unknown): string {
  const text = requiredText(value, URL_MAX);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return invalid();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return invalid();
  return text;
}

function projectOf(value: unknown): string {
  if (typeof value !== "string" || !PROJECT.test(value)) return invalid();
  return value;
}

/** Labels: absent or null is none; otherwise an array of at most 50 strings. */
function labelsOf(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > LABELS_MAX) return invalid();
  return value.map((label: unknown) => boundedText(label, Number.POSITIVE_INFINITY));
}

/** The category: one of the three values. Required for a status change; a creation without one is todo. */
function categoryOf(value: unknown, required: boolean): StatusCategory {
  if (value === undefined || value === null) {
    if (required) return invalid();
    return "todo";
  }
  if (typeof value !== "string" || !CATEGORIES.has(value)) return invalid();
  return value as StatusCategory;
}

/**
 * The creator, when one is sent. A creation needs its id (checked by the caller); a status change may send a creator
 * without one. An id that is sent must be a non-blank string within the limit.
 */
function creatorOf(value: unknown): { id: string | null; name: string | null } | null {
  if (value === undefined || value === null) return null;
  const record = objectOf(value) ?? invalid();
  const id = record.id === undefined || record.id === null ? null : requiredText(record.id, ID_MAX);
  return { id, name: optionalText(record.name) };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Compares two strings in constant time. Unequal lengths fail first, since timingSafeEqual needs equal buffers. */
function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
