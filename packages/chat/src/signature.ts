// Slack request signing, version v0 (DESIGN.md 3.10). Built and tested, but no inbound route is registered:
// chat is outbound only until a chat-to-GitHub identity link exists (D18).
//
// Slack signs `v0:<X-Slack-Request-Timestamp>:<raw body>` with HMAC-SHA256 under the app's signing secret
// and sends `v0=<hex>` in X-Slack-Signature. Requests older than five minutes are refused to stop replays.
import { createHmac, timingSafeEqual } from "node:crypto";

/** Five minutes either side of now, in seconds. */
export const SLACK_SIGNATURE_WINDOW_SEC = 5 * 60;

const SIGNATURE_PATTERN = /^v0=[0-9a-f]{64}$/;
const TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;

/** The v0 signature for a timestamp and raw body. Exported for tests and for a future inbound route. */
export function slackSignature(signingSecret: string, timestamp: string, rawBody: string): string {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`, "utf8").digest("hex")}`;
}

/**
 * True only when the signature is a well-formed v0 signature over this timestamp and raw body, under this
 * secret, and the timestamp is within five minutes of nowSec. The comparison is constant-time.
 */
export function verifySlackSignature(o: { signingSecret: string; timestamp: string; rawBody: string; signature: string; nowSec: number }): boolean {
  if (!o.signingSecret) return false;
  if (!TIMESTAMP_PATTERN.test(o.timestamp)) return false;
  if (!Number.isFinite(o.nowSec)) return false;
  if (Math.abs(o.nowSec - Number(o.timestamp)) > SLACK_SIGNATURE_WINDOW_SEC) return false;
  const presented = o.signature;
  if (!SIGNATURE_PATTERN.test(presented)) return false;
  const expected = Buffer.from(slackSignature(o.signingSecret, o.timestamp, o.rawBody), "utf8");
  const actual = Buffer.from(presented, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
