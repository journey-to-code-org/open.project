// This browser's side of push notifications (ADR 0015): whether it can get them, and turning them on and off. The
// browser APIs come in as `env`, so the logic is testable; the page passes the real ones.

/** Why this browser can't get notifications, or "ready". */
export type PushSupport = "ready" | "unsupported" | "needs-install" | "blocked" | "no-worker";

export interface PushEnv {
  /** navigator.serviceWorker, absent where the browser has none. */
  serviceWorker?: { ready: Promise<{ pushManager: PushManagerLike }>; controller: unknown } | undefined;
  /** window.Notification, absent where the browser has none. */
  Notification?: { permission: NotificationPermission; requestPermission(): Promise<NotificationPermission> } | undefined;
  hasPushManager: boolean;
  /** iPhone or iPad, where only an app added to the home screen can get notifications. */
  ios: boolean;
  /** Running as an installed app (display-mode: standalone). */
  standalone: boolean;
}

export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>;
  subscribe(options: { userVisibleOnly: true; applicationServerKey: Uint8Array }): Promise<PushSubscriptionLike>;
}

export interface PushSubscriptionLike {
  endpoint: string;
  toJSON(): { endpoint?: string; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
}

export function pushSupport(env: PushEnv): PushSupport {
  if (env.ios && !env.standalone) return "needs-install";
  if (!env.serviceWorker || !env.Notification || !env.hasPushManager) return "unsupported";
  if (env.Notification.permission === "denied") return "blocked";
  // The worker registers in production builds only (pwa/register.ts).
  if (!env.serviceWorker.controller) return "no-worker";
  return "ready";
}

/** The VAPID public key (URL-safe base64) as the bytes pushManager.subscribe wants. */
export function keyBytes(base64url: string): Uint8Array {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob(base64);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** This browser's current subscription, or null. */
export async function currentSubscription(env: PushEnv): Promise<PushSubscriptionLike | null> {
  if (!env.serviceWorker) return null;
  return (await env.serviceWorker.ready).pushManager.getSubscription();
}

/**
 * Asks for permission (from a click: browsers require it) and subscribes with the server's key. Resolves the
 * subscription to register, or a reason it couldn't.
 */
export async function subscribe(env: PushEnv, publicKey: string): Promise<{ endpoint: string; keys: { p256dh: string; auth: string } } | { refused: string }> {
  if (!env.serviceWorker || !env.Notification) return { refused: "This browser can't show notifications." };
  const permission = env.Notification.permission === "granted" ? "granted" : await env.Notification.requestPermission();
  if (permission !== "granted") return { refused: "Notifications weren't allowed. You can allow them in the browser's site settings." };
  const manager = (await env.serviceWorker.ready).pushManager;
  const sub = (await manager.getSubscription()) ?? (await manager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!json.endpoint || !p256dh || !auth) return { refused: "The browser gave an incomplete subscription. Try again." };
  return { endpoint: json.endpoint, keys: { p256dh, auth } };
}

const DEVICE_KEY = "op.push.device";

/** The device id this browser registered as. Browser storage can be missing or throw; then nothing is remembered. */
export function rememberedDevice(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): string | null {
  try {
    return storage?.getItem(DEVICE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function rememberDevice(id: string | null, storage: Pick<Storage, "setItem" | "removeItem"> | undefined = globalThis.localStorage): void {
  try {
    if (id) storage?.setItem(DEVICE_KEY, id);
    else storage?.removeItem(DEVICE_KEY);
  } catch {
    // Not remembered: the device list still lets the person remove it.
  }
}

/** The real browser APIs. */
export function browserPushEnv(): PushEnv {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const ua = nav?.userAgent ?? "";
  return {
    serviceWorker: nav && "serviceWorker" in nav ? (nav.serviceWorker as unknown as PushEnv["serviceWorker"]) : undefined,
    Notification: typeof Notification !== "undefined" ? Notification : undefined,
    hasPushManager: typeof window !== "undefined" && "PushManager" in window,
    ios: /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav?.maxTouchPoints ?? 0) > 1),
    standalone: typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches,
  };
}
