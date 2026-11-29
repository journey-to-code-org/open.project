// Teams incoming webhooks and Workflows (DESIGN.md 3.10): POST a message with one Adaptive Card attachment.
// The envelope is the one Microsoft documents for incoming webhooks and for the Workflows "post to a channel
// when a webhook request is received" trigger (VERIFY in a real channel).
import { postWebhook, type ChatMessage, type ChatNotifier } from "./notifier";

export const ADAPTIVE_CARD_VERSION = "1.4";

export function teamsBody(message: ChatMessage): unknown {
  const body = message.blocks?.length ? message.blocks : [{ type: "RichTextBlock", inlines: [{ type: "TextRun", text: message.text }] }];
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: ADAPTIVE_CARD_VERSION,
          body,
        },
      },
    ],
  };
}

export const teamsNotifier: ChatNotifier = {
  platform: "teams",
  async send(webhookUrl, message, fetchFn) {
    await postWebhook("teams", webhookUrl, teamsBody(message), fetchFn);
  },
};
