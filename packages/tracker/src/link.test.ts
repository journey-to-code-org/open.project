import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LINK_CODE_TTL_MS, linkCommentText, noLinkingCommentText, oauthLinkCommentText, trackerLinkId } from "./link";

describe("trackerLinkId", () => {
  it("is the SHA-256 hex of provider|externalId", () => {
    const expected = createHash("sha256").update("jira|10001").digest("hex");
    expect(trackerLinkId("jira", "10001")).toBe(expected);
    expect(trackerLinkId("jira", "10001")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs by provider, so the same id in two trackers is two links", () => {
    expect(trackerLinkId("jira", "7")).not.toBe(trackerLinkId("linear", "7"));
  });
});

describe("linkCommentText", () => {
  it("contains the encoded code in the login link", () => {
    const text = linkCommentText("jira", "https://ops.example.com", "ab c&d");
    expect(text).toContain("https://ops.example.com/auth/github/login?tlink=ab%20c%26d");
  });

  it("drops trailing slashes from the public URL", () => {
    const text = linkCommentText("linear", "https://ops.example.com///", "code");
    expect(text).toContain("confirm: https://ops.example.com/auth/github/login?tlink=code");
  });

  it("carries the code once and no other secret or ticket detail", () => {
    const text = linkCommentText("jira", "https://ops.example.com", "secret-code");
    expect(text.match(/tlink=/g)).toHaveLength(1);
    expect(text.split("secret-code")).toHaveLength(2);
    expect(text).not.toMatch(/PHQ-|ENG-|Ada/);
  });

  it("states the lifetime and the one-paragraph shape", () => {
    const text = linkCommentText("jira", "https://ops.example.com", "code");
    expect(text).toContain("The link works for 15 minutes. Follow it only if you created this ticket.");
    expect(text.split("\n\n")).toHaveLength(3);
    expect(LINK_CODE_TTL_MS).toBe(15 * 60_000);
  });

  it("keeps the default text unchanged when replay is left out or true", () => {
    const fallback = linkCommentText("jira", "https://ops.example.com", "code");
    expect(linkCommentText("jira", "https://ops.example.com", "code", true)).toBe(fallback);
    expect(fallback.endsWith("The link works for 15 minutes. Follow it only if you created this ticket.")).toBe(true);
    expect(fallback).not.toContain("send this ticket again");
  });

  it("asks a bridge creator to send the ticket again when replay is false, in the same three paragraphs", () => {
    const text = linkCommentText("bridge", "https://ops.example.com", "code", false);
    expect(text).toContain("Once you are linked, send this ticket again from the tool so it can be created on GitHub.");
    expect(text).toContain("Follow it only if you created this ticket.");
    expect(text.split("\n\n")).toHaveLength(3);
    expect(text.match(/tlink=/g)).toHaveLength(1);
    expect(text).not.toMatch(/PHQ-|Ada|acme/);
  });
});

describe("oauthLinkCommentText (C-link)", () => {
  it("names the tracker, carries the sign-in start link with no secret, and says who may follow it", () => {
    const text = oauthLinkCommentText("jira", "https://ops.example.com/");
    expect(text).toContain("connect your Jira account to open.project.");
    expect(text).toContain("https://ops.example.com/auth/github/login?tstart=jira");
    expect(text).toContain("Only follow it if you created this ticket.");
    expect(text).not.toContain("tlink=");
    expect(text.split("\n\n")).toHaveLength(3);
  });

  it("names Linear for a Linear ticket", () => {
    const text = oauthLinkCommentText("linear", "https://ops.example.com");
    expect(text).toContain("connect your Linear account to open.project.");
    expect(text).toContain("https://ops.example.com/auth/github/login?tstart=linear");
  });
});

describe("noLinkingCommentText (C-link)", () => {
  it("says linking is not set up on this server, with no link and no code", () => {
    expect(noLinkingCommentText("jira")).toBe(
      "Not created on GitHub: linking Jira accounts is not set up on this server. Ask the open.project administrator to set it up, then create the ticket again.",
    );
    expect(noLinkingCommentText("linear")).toContain("linking Linear accounts is not set up on this server.");
    expect(noLinkingCommentText("linear")).not.toMatch(/https?:|tlink|tstart/);
  });
});
