// Webhook URL allowlist (DESIGN.md 3.10). A chat mapping stores a URL that the server will POST to, so the
// URL must point at the platform's own incoming-webhook endpoint and nowhere else (no SSRF into the network
// the server runs in). The check is exact: https only, no credentials, the default port, an allowlisted host
// and a path of the documented shape. fetch also uses redirect "error", so an allowed host cannot bounce the
// request elsewhere.
//
// VERIFY (live): the Teams host list. Microsoft retired Office 365 connectors in favour of Workflows, whose
// URLs are served from Logic Apps hosts and, for newer flows, from Power Platform environment hosts. The
// shapes below are the ones Microsoft documents and shows in the Workflows "Post to a channel when a webhook
// request is received" template; they are not checked against a real tenant here.

export type ChatPlatform = "slack" | "teams";

export const MAX_WEBHOOK_URL_LENGTH = 2048;

interface HostRule {
  /** Matched against URL.hostname, which the URL parser lower-cases. Anchored at both ends. */
  host: RegExp;
  /** Matched against URL.pathname. Anchored at both ends. */
  path: RegExp;
  /** Whether a query string is part of the endpoint (Workflows URLs carry the signature in the query). */
  query: "forbidden" | "required";
}

const RULES: Record<ChatPlatform, HostRule[]> = {
  slack: [
    // https://hooks.slack.com/services/T000/B000/XXXX (Slack incoming webhooks).
    { host: /^hooks\.slack\.com$/, path: /^\/services\/[A-Z0-9]{1,32}\/[A-Z0-9]{1,32}\/[A-Za-z0-9]{1,64}$/, query: "forbidden" },
  ],
  teams: [
    // Office 365 connector incoming webhooks: https://<tenant>.webhook.office.com/webhookb2/<guid>@<guid>/IncomingWebhook/<id>/<guid>[/<key>]
    {
      host: /^[a-z0-9-]{1,63}\.webhook\.office\.com$/,
      path: /^\/webhookb2\/[0-9a-f-]{36}@[0-9a-f-]{36}\/IncomingWebhook\/[0-9a-f]{32}\/[0-9a-f-]{36}(\/[A-Za-z0-9_-]{1,128})?$/,
      query: "forbidden",
    },
    // Workflows (Logic Apps): https://prod-NN.<region>.logic.azure.com:443/workflows/<id>/triggers/manual/paths/invoke?api-version=...&sig=...
    {
      host: /^prod-[0-9]{1,3}\.[a-z0-9]{1,40}\.logic\.azure\.com$/,
      path: /^\/workflows\/[0-9a-f]{32}\/triggers\/manual\/paths\/invoke$/,
      query: "required",
    },
    // Workflows (Power Platform): https://<env>.<nn>.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/<id>/triggers/manual/paths/invoke?...
    {
      host: /^[a-z0-9]{1,64}\.[a-z0-9]{2}\.environment\.api\.powerplatform\.com$/,
      path: /^\/powerautomate\/automations\/direct\/workflows\/[0-9a-f]{32}\/triggers\/manual\/paths\/invoke$/,
      query: "required",
    },
  ],
};

export type UrlCheck = { ok: true } | { ok: false; reason: string };

const fail = (reason: string): UrlCheck => ({ ok: false, reason });

/**
 * Accepts only the platform's incoming-webhook URL. Reasons are fixed text and never repeat the URL,
 * because the URL is a secret (DESIGN.md 2.10, rule 25).
 */
export function validateWebhookUrl(platform: ChatPlatform, url: string): UrlCheck {
  const rules = RULES[platform];
  if (!rules) return fail("Unknown chat platform");
  if (typeof url !== "string" || url.length === 0) return fail("Enter a webhook URL");
  if (url.length > MAX_WEBHOOK_URL_LENGTH) return fail("The webhook URL is too long");
  // Whitespace, control characters and backslashes are rejected before parsing, because the URL parser
  // would silently strip or rewrite them and the stored value must be exactly what was checked.
  if (/[\s\u0000-\u001f\u007f\\]/.test(url)) return fail("The webhook URL contains characters that are not allowed");

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail("The webhook URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") return fail("The webhook URL must use https");
  const authority = url.slice(url.indexOf("//") + 2).split(/[/?#]/)[0] ?? "";
  if (parsed.username || parsed.password || authority.includes("@")) {
    return fail("The webhook URL must not contain credentials");
  }
  if (parsed.port !== "" && parsed.port !== "443") return fail("The webhook URL must use the default https port");
  if (parsed.hash || url.includes("#")) return fail("The webhook URL must not contain a fragment");

  const label = platform === "slack" ? "Slack" : "Teams";
  const hostRules = rules.filter((r) => r.host.test(parsed.hostname));
  if (hostRules.length === 0) return fail(`The webhook URL is not a ${label} incoming-webhook host`);
  const rule = hostRules.find((r) => r.path.test(parsed.pathname));
  if (!rule) return fail(`The webhook URL path is not a ${label} incoming-webhook path`);
  if (rule.query === "forbidden" && parsed.search) return fail("The webhook URL must not contain a query string");
  if (rule.query === "required" && parsed.search.length <= 1) return fail("The webhook URL is missing its signature");
  return { ok: true };
}
