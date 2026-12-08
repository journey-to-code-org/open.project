// The generic webhook bridge (ADR 0012, B-a to B-h): a provider for any tool that can send and receive signed webhooks,
// driven by a no-code tool or a small script. The bridge cannot be read back, so getTicket answers null, and a ticket
// reaches open.project only inside its webhook. The wire protocol is written in webhook.ts (inbound) and outbound.ts.
import { TrackerError, type TrackerAdapter } from "../types";
import { checkBridgeOutboundUrl, postBridgeMessage } from "./outbound";
import { parseBridgeWebhook, verifyBridgeWebhook } from "./webhook";

export { checkBridgeOutboundUrl } from "./outbound";

export interface BridgeConfig {
  /** Signs inbound webhooks and outbound messages with HMAC-SHA256. Empty means every inbound webhook is refused. */
  secret: string;
  /** The one URL every outbound message is posted to. https is required, except localhost and 127.0.0.1 in tests. */
  outboundUrl: string;
}

export function createBridgeAdapter(config: BridgeConfig, fetchFn: typeof fetch = fetch): TrackerAdapter {
  // Checked here, once, so a bad URL fails at boot rather than on the first message (as Jira's base URL does).
  const outbound = { secret: config.secret, outboundUrl: checkBridgeOutboundUrl(config.outboundUrl) };

  return {
    provider: "bridge",
    canRead: false,

    verifyWebhook(headers, rawBody) {
      return verifyBridgeWebhook(config.secret, headers, rawBody);
    },

    parseWebhook(_headers, rawBody) {
      const parsed = parseBridgeWebhook(rawBody);
      return parsed.kind === "event" ? parsed.event : null;
    },

    // The bridge is never asked what a ticket holds (B-a). The sink keeps the link's last category instead.
    async getTicket() {
      return null;
    },

    async moveToCategory(externalId, category, context) {
      // Only the outbound sink moves categories, and it always has the GitHub side to hand over.
      if (!context) throw new TrackerError("bridge category change without its GitHub context", null);
      await postBridgeMessage(fetchFn, outbound, {
        event: "ticket.category",
        ticket: { id: externalId },
        category,
        reason: context.reason,
        github: context.github,
      });
      return "changed";
    },

    async comment(externalId, text) {
      await postBridgeMessage(fetchFn, outbound, { event: "ticket.comment", ticket: { id: externalId }, text });
    },

    // The bridge cannot be read back, and it sends no comment events: comments go one way, to the bridge (D68).
    async getComment() {
      return null;
    },

    async addRemoteLink(externalId, link) {
      await postBridgeMessage(fetchFn, outbound, {
        event: "ticket.link",
        ticket: { id: externalId },
        url: link.url,
        title: link.title,
      });
    },

    async selfAccountId() {
      return null;
    },
  };
}
