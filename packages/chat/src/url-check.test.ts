// Webhook URL allowlist (DESIGN.md 3.10): an accept and reject table per platform.
import { describe, expect, it } from "vitest";
import { MAX_WEBHOOK_URL_LENGTH, validateWebhookUrl, type ChatPlatform } from "./url-check";

const SLACK = "https://hooks.slack.com/services/T00000000/B00000000/SECRETSECRETSECRET";
const TEAMS_CONNECTOR =
  "https://contoso.webhook.office.com/webhookb2/11111111-2222-3333-4444-555555555555@66666666-7777-8888-9999-000000000000/IncomingWebhook/0123456789abcdef0123456789abcdef/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TEAMS_LOGIC =
  "https://prod-12.westus.logic.azure.com:443/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=abc";
const TEAMS_POWER =
  "https://default0123456789abcdef0123456789ab.cd.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=1&sp=x&sv=1.0&sig=y";

const accept: [ChatPlatform, string][] = [
  ["slack", SLACK],
  ["slack", "https://HOOKS.SLACK.COM/services/T00000000/B00000000/SECRETSECRETSECRET"],
  ["teams", TEAMS_CONNECTOR],
  ["teams", `${TEAMS_CONNECTOR}/V2abc_def-1`],
  ["teams", TEAMS_LOGIC],
  ["teams", TEAMS_POWER],
];

const reject: [string, ChatPlatform, string][] = [
  ["http instead of https", "slack", SLACK.replace("https://", "http://")],
  ["a lookalike host with the real host as a prefix", "slack", SLACK.replace("hooks.slack.com", "hooks.slack.com.evil.example")],
  ["a lookalike host with the real host as a suffix", "slack", SLACK.replace("hooks.slack.com", "evilhooks.slack.com")],
  ["a lookalike host with a dash", "slack", SLACK.replace("hooks.slack.com", "hooks-slack.com")],
  ["credentials before the host", "slack", SLACK.replace("https://", "https://hooks.slack.com@")],
  ["an empty userinfo", "slack", SLACK.replace("https://", "https://@")],
  ["a non-default port", "slack", SLACK.replace("hooks.slack.com", "hooks.slack.com:8443")],
  ["a path outside the allowlist", "slack", "https://hooks.slack.com/workflows/T00000000/A00000000/123/abc"],
  ["a path with extra segments", "slack", `${SLACK}/extra`],
  ["a path that walks up", "slack", "https://hooks.slack.com/services/../api/chat.postMessage"],
  ["a query string on Slack", "slack", `${SLACK}?channel=general`],
  ["a fragment", "slack", `${SLACK}#x`],
  ["whitespace", "slack", ` ${SLACK}`],
  ["a backslash", "slack", SLACK.replace("/services/", "\\services/")],
  ["a Teams URL for Slack", "slack", TEAMS_CONNECTOR],
  ["a Slack URL for Teams", "teams", SLACK],
  ["not a URL", "slack", "hooks.slack.com/services/T0/B0/X"],
  ["javascript:", "slack", "javascript:alert(1)"],
  ["empty", "slack", ""],
  ["too long", "slack", `${SLACK}${"X".repeat(MAX_WEBHOOK_URL_LENGTH)}`],
  ["a lookalike Teams host", "teams", TEAMS_CONNECTOR.replace("webhook.office.com", "webhook.office.com.evil.example")],
  ["a Teams host under another domain", "teams", TEAMS_CONNECTOR.replace("contoso.webhook.office.com", "contoso.webhook-office.com")],
  ["a Teams connector path outside the allowlist", "teams", "https://contoso.webhook.office.com/admin/settings"],
  ["a Logic Apps host with another path", "teams", "https://prod-12.westus.logic.azure.com/subscriptions/abc/resourceGroups/x"],
  ["a Logic Apps URL without its signature", "teams", TEAMS_LOGIC.slice(0, TEAMS_LOGIC.indexOf("?"))],
  ["a Logic Apps lookalike host", "teams", TEAMS_LOGIC.replace("logic.azure.com", "logic.azure.com.evil.example")],
  ["an http Teams URL", "teams", TEAMS_CONNECTOR.replace("https://", "http://")],
];

describe("validateWebhookUrl", () => {
  it.each(accept)("accepts %s %s", (platform, url) => {
    expect(validateWebhookUrl(platform, url)).toEqual({ ok: true });
  });

  it.each(reject)("rejects %s", (_label, platform, url) => {
    const r = validateWebhookUrl(platform, url);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason.length).toBeGreaterThan(0);
      // The URL is a secret: a reason never repeats it.
      expect(r.reason).not.toContain("XXXXXXXX");
      expect(r.reason).not.toContain("0123456789abcdef");
    }
  });

  it("rejects an unknown platform", () => {
    expect(validateWebhookUrl("discord" as ChatPlatform, SLACK).ok).toBe(false);
  });
});
