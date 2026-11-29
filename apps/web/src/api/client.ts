export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiErrorBody {
  error?: string;
  reauth?: boolean;
  gate?: string;
  /** A 400 from a check of several fields: each failing field's message, by field id. */
  errors?: Record<string, string>;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body: ApiErrorBody = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Dispatched on window when a response says the person must sign in again (section 5.5, reauth: true). */
export const REAUTH_EVENT = "open-project:reauth";

/**
 * Sends a request as the signed-in person. Every mutation carries a JSON content type and a JSON body,
 * even when it has no fields, because the server requires it (section 5.0).
 */
export async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin" };
  if (method !== "GET") {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(path, init);
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as ApiErrorBody & Record<string, unknown>;
  if (!res.ok) {
    // Any 401 means the session is gone (expired, revoked, signed out in another tab), even when the
    // server's session check answers without the reauth flag, so the sign-in-again banner always shows.
    const error = new ApiError(res.status, data.error ?? res.statusText, {
      error: data.error,
      reauth: res.status === 401 ? true : data.reauth,
      gate: data.gate,
      errors: messageMap(data.errors),
    });
    if (error.body.reauth) notifyReauth();
    throw error;
  }
  return data as T;
}

function notifyReauth(): void {
  if (typeof globalThis.dispatchEvent === "function" && typeof Event === "function") {
    globalThis.dispatchEvent(new Event(REAUTH_EVENT));
  }
}

/** A map of field id to message, or undefined when the value is anything else. */
function messageMap(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.values(value).every((message) => typeof message === "string") ? (value as Record<string, string>) : undefined;
}

/** Fills `:name` placeholders in a route template. Each value is URL-encoded. */
export function path(template: string, params: Record<string, string | number>): string {
  return template.replace(/:([A-Za-z]+)/g, (_match, key: string) => {
    if (!(key in params)) throw new Error(`missing route parameter: ${key}`);
    return encodeURIComponent(String(params[key]));
  });
}
