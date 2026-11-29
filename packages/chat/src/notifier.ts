// Outbound chat notifiers (DESIGN.md 3.10 and 4.6). One HTTP attempt per call: a failed send throws, and the
// outbox retries the job for that one channel (ADR 0005, at-least-once). Errors carry fixed text and the
// status code only, so a webhook URL (a secret) can never reach last_error, a log line or a reply (rule 25).
import { validateWebhookUrl, type ChatPlatform } from "./url-check";

export interface ChatMessage {
  text: string;
  blocks?: unknown[];
}

export interface ChatNotifier {
  readonly platform: ChatPlatform;
  send(webhookUrl: string, message: ChatMessage, fetchFn?: typeof fetch): Promise<void>;
}

/** Per-request timeout. Slack and Teams answer in well under this when they are healthy. */
export const SEND_TIMEOUT_MS = 10_000;

/**
 * A send that did not reach the platform or was refused by it. `status` is the HTTP status when there was
 * one. The message is fixed text: it never includes the URL, the response body or the underlying cause.
 */
export class ChatSendError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "ChatSendError";
  }
}

/**
 * POSTs a JSON body to a webhook URL. The URL is checked against the platform allowlist again before the
 * request (defence in depth: a row written before a rule change, or a corrupted row, is not followed).
 * Redirects are errors, so an allowlisted host cannot send the request elsewhere.
 */
export async function postWebhook(platform: ChatPlatform, webhookUrl: string, body: unknown, fetchFn: typeof fetch = fetch): Promise<void> {
  if (!validateWebhookUrl(platform, webhookUrl).ok) throw new ChatSendError(`${platform} webhook URL is not allowed`);
  let res: Response;
  try {
    res = await fetchFn(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = (err as { name?: string } | null)?.name === "TimeoutError";
    // The cause is dropped on purpose: Node's fetch errors can name the host and path.
    throw new ChatSendError(timedOut ? `${platform} webhook timed out` : `${platform} webhook request failed`);
  }
  // The body is not read: it is not needed, and an error page could echo the URL.
  await res.body?.cancel().catch(() => undefined);
  if (res.status < 200 || res.status >= 300) throw new ChatSendError(`${platform} webhook answered HTTP ${res.status}`, res.status);
}
