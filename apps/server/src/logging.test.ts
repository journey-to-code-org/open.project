import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { LOG_REDACT_PATHS, loggerOptions, redactUrl } from "./logging";

describe("redactUrl", () => {
  it("drops the query string for the OAuth callback and login", () => {
    expect(redactUrl("/auth/github/callback?code=OAUTHCODE&state=S1")).toBe("/auth/github/callback");
    expect(redactUrl("/auth/github/login?link=LINKCODE")).toBe("/auth/github/login");
  });

  it("keeps ordinary query strings but redacts secret-looking values", () => {
    expect(redactUrl("/api/events?projectId=P1")).toBe("/api/events?projectId=P1");
    const out = redactUrl("/x?token=abc123&keep=1");
    expect(out).toContain("keep=1");
    expect(out).not.toContain("abc123");
  });

  it("leaves a path without a query string alone", () => {
    expect(redactUrl("/healthz")).toBe("/healthz");
  });

  it("replaces the calendar feed token in the path, with or without a query string", () => {
    expect(redactUrl("/calendar/SECRET-FEED-TOKEN.ics")).toBe("/calendar/[redacted]");
    expect(redactUrl("/calendar/SECRET-FEED-TOKEN.ics?x=1")).toBe("/calendar/[redacted]");
    expect(redactUrl("/calendar/SECRET-FEED-TOKEN.ics")).not.toContain("SECRET-FEED-TOKEN");
  });
});

describe("log redaction paths", () => {
  it("names the cookie, authorization and webhook signature headers", () => {
    expect(LOG_REDACT_PATHS).toEqual(expect.arrayContaining(["req.headers.cookie", "req.headers.authorization", 'req.headers["x-hub-signature-256"]']));
  });
});

describe("request log lines", () => {
  it("never contain the OAuth code, cookies or the authorization header", async () => {
    const lines: string[] = [];
    const stream = { write: (line: string) => void lines.push(line) };
    const app = Fastify({ logger: { level: "info", stream, ...loggerOptions() } });
    app.get("/auth/github/callback", async () => "ok");
    await app.inject({
      url: "/auth/github/callback?code=SECRET-OAUTH-CODE&state=STATE-VALUE",
      headers: { cookie: "op_sid=SECRET-COOKIE", authorization: "Bearer SECRET-BEARER" },
    });
    await app.close();
    const text = lines.join("");
    expect(text).toContain("/auth/github/callback");
    expect(text).not.toContain("SECRET-OAUTH-CODE");
    expect(text).not.toContain("STATE-VALUE");
    expect(text).not.toContain("SECRET-COOKIE");
    expect(text).not.toContain("SECRET-BEARER");
  });
});
