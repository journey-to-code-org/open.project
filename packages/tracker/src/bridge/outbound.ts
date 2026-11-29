// The generic bridge's outbound side (ADR 0012, B-d, B-e): signed POSTs to the one configured URL. The messages carry the
// link's category changes, comments and links, and never a ticket title, description, comment text or person's name (D-f).
// A non-2xx answer throws TrackerError with the status. The answer's body is never copied into an error.
//
// Wire protocol, outbound (the docs copy this text; keep it in step with the code):
//   OUTBOUND: POST to BRIDGE_OUTBOUND_URL, Content-Type application/json, headers X-Open-Project-Event: <event name> and
//   X-Open-Project-Signature: sha256=<hex HMAC-SHA256 of the raw body with BRIDGE_SECRET>. Timeout 10 seconds. A non-2xx
//   answer throws TrackerError(message, status). Bodies:
//     ticket.category: {"event": "ticket.category", "ticket": {"id"}, "category": "todo|in_progress|done",
//                       "reason": "status|closed|merged|reopened|answered",
//                       "github": {"kind": "draft|issue|pull_request|discussion", "number": number|null, "url": string|null}}
//     ticket.comment:  {"event": "ticket.comment", "ticket": {"id"}, "text": string}
//     ticket.link:     {"event": "ticket.link", "ticket": {"id"}, "url": string, "title": string}
//
// Reading of the protocol here: a redirect is not followed, so the signed body goes only to the configured URL. A network
// failure, a timeout and a non-2xx answer each throw TrackerError; the message names the event and never the URL or body.
import { createHmac } from "node:crypto";
import { TrackerError, type StatusCategory, type TransitionReason } from "../types";

const TIMEOUT_MS = 10_000;

/** One message to the bridge, in the shape the protocol gives it. */
export type BridgeMessage =
  | {
      event: "ticket.category";
      ticket: { id: string };
      category: StatusCategory;
      reason: TransitionReason;
      github: { kind: "draft" | "issue" | "pull_request" | "discussion"; number: number | null; url: string | null };
    }
  | { event: "ticket.comment"; ticket: { id: string }; text: string }
  | { event: "ticket.link"; ticket: { id: string }; url: string; title: string };

/**
 * The outbound URL, trimmed when it is allowed: https, or http for localhost and 127.0.0.1 (tests). Anything else throws.
 * The message never echoes the URL, since a URL can carry a token.
 */
export function checkBridgeOutboundUrl(raw: string): string {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("the bridge outbound URL must be an absolute URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol === "https:" || (url.protocol === "http:" && local)) return text;
  throw new Error("the bridge outbound URL must use https (http is allowed only for localhost or 127.0.0.1)");
}

/** Signs one message and posts it. Throws TrackerError when the send fails or the answer is not 2xx. */
export async function postBridgeMessage(
  fetchFn: typeof fetch,
  config: { secret: string; outboundUrl: string },
  message: BridgeMessage,
): Promise<void> {
  const raw = JSON.stringify(message);
  const signature = `sha256=${createHmac("sha256", config.secret).update(raw, "utf8").digest("hex")}`;
  let response: Response;
  try {
    response = await fetchFn(config.outboundUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-open-project-event": message.event,
        "x-open-project-signature": signature,
      },
      body: raw,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // The failure's own text is dropped: it can name the URL.
    throw new TrackerError(`bridge ${message.event} did not complete`, null);
  }
  // The answer's body is not needed, so it is discarded unread.
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new TrackerError(`bridge ${message.event} was refused`, response.status);
}
