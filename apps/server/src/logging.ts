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

/** The calendar feed route (routes/calendar-feed.ts). Its one path segment is the feed token, so the whole segment is logged as [redacted]. */
const CALENDAR_FEED_PATH = /^\/calendar\/[^/]+$/;

/**
 * The URL as it may be logged. Query strings are dropped for /auth/github/callback and
 * /auth/github/login, so an OAuth code never reaches the log. A calendar feed's token is replaced in the path.
 */
export function redactUrl(url: string): string {
  const q = url.indexOf("?");
  const path = q === -1 ? url : url.slice(0, q);
  if (CALENDAR_FEED_PATH.test(path)) return "/calendar/[redacted]";
  if (q === -1) return path;
  if (DROP_QUERY_PATHS.has(path)) return path;
  const params = new URLSearchParams(url.slice(q + 1));
  const kept = new URLSearchParams();
  for (const [key, value] of params) kept.append(key, SECRET_KEYS.test(key) ? "[redacted]" : value);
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
