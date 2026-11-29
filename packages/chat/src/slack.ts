// Slack incoming webhooks (DESIGN.md 3.10): POST {"text": ..., "blocks": [...]} to the hooks.slack.com URL.
import { postWebhook, type ChatMessage, type ChatNotifier } from "./notifier";

export function slackBody(message: ChatMessage): { text: string; blocks?: unknown[] } {
  return message.blocks?.length ? { text: message.text, blocks: message.blocks } : { text: message.text };
}

export const slackNotifier: ChatNotifier = {
  platform: "slack",
  async send(webhookUrl, message, fetchFn) {
    await postWebhook("slack", webhookUrl, slackBody(message), fetchFn);
  },
};
