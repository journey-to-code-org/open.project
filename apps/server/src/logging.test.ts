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
    expect(redactUrl("/calendar/SECRET-FEED-TOKEN.ics?x=1")).toBe("/calendar/[redacted]?x=1");
    expect(redactUrl("/calendar/SECRET-FEED-TOKEN.ics")).not.toContain("SECRET-FEED-TOKEN");
  });
});

describe("redactUrl on the calendar feed, for every URL shape", () => {
  const TOKEN = "SECRET-FEED-TOKEN-0123456789abcdefgh";

  it.each([
    ["/calendar/TOKEN.ics", "/calendar/[redacted]"],
    ["/calendar/TOKEN.ics/", "/calendar/[redacted]"],
    ["/Calendar/TOKEN.ics", "/calendar/[redacted]"],
    ["/CALENDAR/TOKEN.ics", "/calendar/[redacted]"],
    ["//calendar/TOKEN.ics", "//calendar/[redacted]"],
    ["/calendar//TOKEN.ics", "/calendar/[redacted]"],
    ["http://open.example/calendar/TOKEN.ics", "http://open.example/calendar/[redacted]"],
    ["HTTP://OPEN.EXAMPLE:8080/Calendar/TOKEN.ics", "HTTP://OPEN.EXAMPLE:8080/calendar/[redacted]"],
  ])("redacts the token from %s and keeps the query string", (shape, expected) => {
    const url = shape.replace("TOKEN", TOKEN);
    expect(redactUrl(url)).toBe(expected);
    expect(redactUrl(url)).not.toContain(TOKEN);
    expect(redactUrl(`${url}?x=1&y=2`)).toBe(`${expected}?x=1&y=2`);
    expect(redactUrl(`${url}?x=1`)).not.toContain(TOKEN);
  });

  it("redacts a copy of the token that is repeated in the query string, and a calendar path in a query value", () => {
    const repeated = redactUrl(`/calendar/${TOKEN}.ics?again=${TOKEN}`);
    expect(repeated.startsWith("/calendar/[redacted]?again=")).toBe(true);
    expect(repeated).not.toContain(TOKEN);
    expect(redactUrl(`/api/x?next=/calendar/${TOKEN}.ics&keep=1`)).not.toContain(TOKEN);
    expect(redactUrl(`/api/x?next=/calendar/${TOKEN}.ics&keep=1`)).toContain("keep=1");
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
