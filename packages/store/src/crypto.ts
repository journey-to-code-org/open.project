import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Sealed values carry this prefix. Values sealed before versioning (no prefix) still open,
 * so existing rows keep working after the upgrade (DESIGN.md 2.10, 8 rule 21).
 */
const VERSION_PREFIX = "v1:";
const VERSION_PATTERN = /^v(\d+):/;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function parseKey(hex: string, name: string): Buffer {
  const key = Buffer.from(hex, "hex");
  if (key.length !== 32) throw new Error(`${name} must be 32 bytes of hex (openssl rand -hex 32)`);
  return key;
}

/**
 * AES-256-GCM sealing for tokens at rest. Format: "v1:" + base64(iv | tag | ciphertext).
 * New values always use the current key. Opening tries the current key, then the previous key
 * (TOKEN_ENCRYPTION_KEY_PREVIOUS), so the key can rotate without re-encrypting every row first.
 */
export class TokenCipher {
  private readonly keys: Buffer[];

  constructor(hexKey: string, previousHexKey?: string | null) {
    const keys = [parseKey(hexKey, "TOKEN_ENCRYPTION_KEY")];
    if (previousHexKey) keys.push(parseKey(previousHexKey, "TOKEN_ENCRYPTION_KEY_PREVIOUS"));
    this.keys = keys;
  }

  seal(plain: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.keys[0]!, iv);
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return VERSION_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
  }

  open(sealed: string): string {
    const version = VERSION_PATTERN.exec(sealed);
    if (version && version[0] !== VERSION_PREFIX) throw new Error("sealed value has an unsupported version");
    const body = version ? sealed.slice(VERSION_PREFIX.length) : sealed;
    const buf = Buffer.from(body, "base64");
    if (buf.length <= IV_BYTES + TAG_BYTES) throw new Error("sealed value is malformed");
    const iv = buf.subarray(0, IV_BYTES);
    const tag = buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ct = buf.subarray(IV_BYTES + TAG_BYTES);
    for (const key of this.keys) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      } catch {
        // Try the next key. The error text never includes the value or the key.
      }
    }
    throw new Error("sealed value cannot be opened with the configured keys");
  }
}

export function randomId(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

/** SHA-256 hex of a secret. Sessions and link codes are stored only in this form (DESIGN.md 2.10). */
export function hashSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Letters and digits that are hard to confuse when typed (no 0/O, 1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * A one-time chat link code (D18), typed by hand in Slack or Teams: 12 characters from a 31-letter alphabet, about 59
 * bits, shown as XXXX-XXXX-XXXX. It lives 10 minutes and is spent on first use. Upper case; a typed code is upper-cased.
 */
export function chatLinkCode(): string {
  const bytes = randomBytes(12);
  let out = "";
  for (let i = 0; i < 12; i++) {
    // 256 is not a multiple of 31, so reject the top values to keep every letter equally likely.
    let b = bytes[i]!;
    while (b >= 248) b = randomBytes(1)[0]!;
    out += CODE_ALPHABET[b % 31];
    if (i === 3 || i === 7) out += "-";
  }
  return out;
}

/** The stored form of a typed code: dashes, spaces and case do not matter. A code that cannot be one gives "". */
export function normalizeChatLinkCode(typed: string): string {
  const raw = typed.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (raw.length !== 12) return "";
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}
