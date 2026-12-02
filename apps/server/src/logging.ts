// Request-log redaction (DESIGN.md 2.10, rule 10). Query strings are dropped for the two OAuth
// entry points; other query strings keep their names but lose the values of secret-looking keys.

/** Fastify logger redact paths. Cookie and authorization headers are never logged. */
export const LOG_REDACT_PATHS: string[] = [
  "req.headers.cookie",
  "req.headers.authorization",
  'req.headers["x-hub-signature-256"]',
  'req.headers["set-cookie"]',
  "res.headers['set-cookie']",
];

/** Paths whose query string is dropped entirely: it carries an OAuth code or a Discord link code. */
const DROP_QUERY_PATHS = new Set(["/auth/github/callback", "/auth/github/login"]);

/** Query keys whose values are never logged. */
const SECRET_KEYS = /^(code|state|link|token|access_token|refresh_token|signature|secret)$/i;

/**
 * The calendar feed (routes/calendar-feed.ts) carries its token after "/calendar/". Any case, a trailing slash, doubled
 * slashes and an absolute-form target all count: everything from "/calendar/" to the end of the path is the token.
 */
const CALENDAR_TAIL = /\/calendar\/[\s\S]*/i;
const CALENDAR_REDACTED = "/calendar/[redacted]";

/** The feed token inside a matched "/calendar/..." tail: no slashes around it and no ".ics". */
function feedToken(tail: string): string {
  return tail
    .slice("/calendar/".length)
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.ics$/i, "");
}

/** Replaces any calendar tail in a query key or value, and any copy of the feed token, so the token never reaches the log. */
function hideFeedToken(text: string, token: string): string {
  const hidden = text.replace(CALENDAR_TAIL, CALENDAR_REDACTED);
  return token === "" ? hidden : hidden.replaceAll(token, "[redacted]");
}

/**
 * The URL as it may be logged. Query strings are dropped for /auth/github/callback and
 * /auth/github/login, so an OAuth code never reaches the log. A calendar feed's token is replaced in the path, and the
 * rest of the query string is kept (with its secret-looking values redacted, as for any other URL).
 */
export function redactUrl(url: string): string {
  const q = url.indexOf("?");
  const rawPath = q === -1 ? url : url.slice(0, q);
  const feed = CALENDAR_TAIL.exec(rawPath);
  const path = feed ? `${rawPath.slice(0, feed.index)}${CALENDAR_REDACTED}` : rawPath;
  if (q === -1) return path;
  if (DROP_QUERY_PATHS.has(rawPath)) return path;
  const token = feed ? feedToken(feed[0]) : "";
  const params = new URLSearchParams(url.slice(q + 1));
  const kept = new URLSearchParams();
  for (const [key, value] of params) {
    kept.append(hideFeedToken(key, token), SECRET_KEYS.test(key) ? "[redacted]" : hideFeedToken(value, token));
  }
  const rendered = kept.toString();
  return rendered ? `${path}?${rendered}` : path;
}

/** Logger options for buildApp: request serializer uses redactUrl and the redact paths above. */
export function loggerOptions() {
  return {
    redact: LOG_REDACT_PATHS,
    serializers: {
      req(req: { method?: string; url?: string; remoteAddress?: string; ip?: string }) {
        return { method: req.method, url: redactUrl(req.url ?? ""), remoteAddress: req.remoteAddress ?? req.ip };
      },
    },
  };
}
