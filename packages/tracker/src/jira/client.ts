// The one HTTP helper for the Jira adapter (ADR 0012). Every call goes through send(): basic auth with the
// integration's API token, a 15 second timeout, and TrackerError on any refusal. Errors never carry the response
// body, because a body can echo ticket text (D-f).
import { TrackerError } from "../types";

const TIMEOUT_MS = 15_000;
/** Plain http is allowed only for a loopback host, so tests can use a local fake server. */
const LOOPBACK_HTTP = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/;

export interface JiraClientOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
}

export interface JiraClient {
  /** GET a path under the base URL. Resolves with the parsed JSON. */
  get(operation: string, path: string): Promise<unknown>;
  /** POST a JSON body. Resolves with the parsed JSON, or null when the reply is empty (for example 204). */
  post(operation: string, path: string, body: unknown): Promise<unknown>;
}

/** The base URL without trailing slashes. Throws TrackerError unless it is https, or http on loopback. */
export function normalizeBaseUrl(raw: string): string {
  // The scheme is judged on the value as given: stripping slashes first would turn "https://" into "https:".
  if (!raw.startsWith("https://") && !LOOPBACK_HTTP.test(raw)) {
    throw new TrackerError("Jira base URL must use https", null);
  }
  const base = raw.replace(/\/+$/, "");
  if (!isUrlWithHost(base)) throw new TrackerError("Jira base URL is not a valid URL", null);
  return base;
}

function isUrlWithHost(value: string): boolean {
  try {
    return new URL(value).host !== "";
  } catch {
    return false;
  }
}

export function createJiraClient(options: JiraClientOptions, fetchFn: typeof fetch): JiraClient {
  const authorization = `Basic ${Buffer.from(`${options.email}:${options.apiToken}`, "utf8").toString("base64")}`;

  async function send(method: "GET" | "POST", operation: string, path: string, body?: unknown): Promise<unknown> {
    // The label names the operation only: no URL, no reply body, no ticket field.
    const label = `Jira ${method} ${operation} failed`;
    const headers: Record<string, string> = { Authorization: authorization, Accept: "application/json" };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await fetchFn(`${options.baseUrl}${path}`, init);
    } catch {
      throw new TrackerError(label, null);
    }
    if (!response.ok) {
      // Drop the reply unread: it is never put in an error.
      await response.body?.cancel().catch(() => undefined);
      throw new TrackerError(label, response.status);
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new TrackerError(label, null);
    }
    if (text === "") return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new TrackerError(label, null);
    }
  }

  return {
    get: (operation, path) => send("GET", operation, path),
    post: (operation, path, body) => send("POST", operation, path, body),
  };
}
