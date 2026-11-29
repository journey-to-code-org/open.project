// Slack v0 request signatures (DESIGN.md 3.10, D18). The expected value is computed here with node:crypto,
// independently of the implementation.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { slackSignature, verifySlackSignature } from "./signature";

const secret = "8f742231b10e8888abcd99yyyzzz85a5";
const timestamp = "1531420618";
const rawBody =
  "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
const nowSec = Number(timestamp) + 30;

function vector(s = secret, ts = timestamp, body = rawBody): string {
  return `v0=${createHmac("sha256", s).update(`v0:${ts}:${body}`).digest("hex")}`;
}

describe("verifySlackSignature", () => {
  it("accepts the known vector computed with node:crypto", () => {
    const signature = vector();
    expect(slackSignature(secret, timestamp, rawBody)).toBe(signature);
    expect(verifySlackSignature({ signingSecret: secret, timestamp, rawBody, signature, nowSec })).toBe(true);
  });

  it("accepts a timestamp exactly five minutes old and refuses one a second older", () => {
    const signature = vector();
    expect(verifySlackSignature({ signingSecret: secret, timestamp, rawBody, signature, nowSec: Number(timestamp) + 300 })).toBe(true);
    expect(verifySlackSignature({ signingSecret: secret, timestamp, rawBody, signature, nowSec: Number(timestamp) + 301 })).toBe(false);
  });

  it("refuses a timestamp from more than five minutes in the future", () => {
    expect(verifySlackSignature({ signingSecret: secret, timestamp, rawBody, signature: vector(), nowSec: Number(timestamp) - 301 })).toBe(false);
  });

  it("refuses a changed body", () => {
    expect(verifySlackSignature({ signingSecret: secret, timestamp, rawBody: `${rawBody}&x=1`, signature: vector(), nowSec })).toBe(false);
  });

  it("refuses a wrong secret", () => {
    expect(verifySlackSignature({ signingSecret: `${secret}x`, timestamp, rawBody, signature: vector(), nowSec })).toBe(false);
    expect(verifySlackSignature({ signingSecret: "", timestamp, rawBody, signature: vector(""), nowSec })).toBe(false);
  });

  it("refuses a signature for another timestamp, even inside the window", () => {
    const other = String(Number(timestamp) + 1);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: other, rawBody, signature: vector(), nowSec })).toBe(false);
  });

  it("refuses malformed signatures and timestamps", () => {
    const good = vector();
    for (const signature of ["", good.slice(3), `v1=${good.slice(3)}`, good.toUpperCase(), `${good}0`, ` ${good}`]) {
      expect(verifySlackSignature({ signingSecret: secret, timestamp, rawBody, signature, nowSec })).toBe(false);
    }
    for (const ts of ["", "abc", "1531420618.5", "-1531420618"]) {
      expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, rawBody, signature: vector(secret, ts), nowSec })).toBe(false);
    }
  });
});
