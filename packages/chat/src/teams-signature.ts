// Teams outgoing webhook signatures (D18). Teams signs the raw request body with HMAC-SHA256, keyed by the webhook's
// security token decoded from base64, and sends "HMAC <base64 signature>" in the Authorization header.
// https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook (VERIFY against a live request, LV5)
import { createHmac, timingSafeEqual } from "node:crypto";

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function teamsSignature(securityToken: string, rawBody: string | Buffer): string {
  return createHmac("sha256", Buffer.from(securityToken, "base64")).update(rawBody).digest("base64");
}

/** True only for "HMAC <signature>" over this exact body under this token. Constant-time compare. */
export function verifyTeamsSignature(o: { securityToken: string; rawBody: string | Buffer; authorization: string | undefined }): boolean {
  if (!o.securityToken || !BASE64.test(o.securityToken)) return false;
  const m = /^HMAC ([A-Za-z0-9+/]+={0,2})$/.exec(o.authorization ?? "");
  if (!m) return false;
  const expected = Buffer.from(teamsSignature(o.securityToken, o.rawBody), "utf8");
  const actual = Buffer.from(m[1]!, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** A security token as Teams shows it: base64 of at least 16 bytes. */
export function isTeamsSecurityToken(token: string): boolean {
  return BASE64.test(token) && Buffer.from(token, "base64").length >= 16;
}
