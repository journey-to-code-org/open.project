import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verify GitHub's `X-Hub-Signature-256` header against the raw request body.
 * Must run on the exact bytes GitHub sent, before any JSON parsing.
 */
export function verifyGitHubSignature(secret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const actual = Buffer.from(header);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function signGitHubPayload(secret: string, rawBody: string | Buffer): string {
  return "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
}
