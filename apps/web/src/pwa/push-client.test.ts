import { describe, expect, it, vi } from "vitest";
import { keyBytes, pushSupport, rememberDevice, rememberedDevice, subscribe, type PushEnv, type PushSubscriptionLike } from "./push-client";

function env(over: Partial<PushEnv> = {}, sub: PushSubscriptionLike | null = null) {
  const subscribed: PushSubscriptionLike = {
    endpoint: "https://fcm.googleapis.com/fcm/send/new",
    toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/new", keys: { p256dh: "P", auth: "A" } }),
    unsubscribe: async () => true,
  };
  const manager = { getSubscription: vi.fn(async () => sub), subscribe: vi.fn(async () => subscribed) };
  const notification = { permission: "default" as NotificationPermission, requestPermission: vi.fn(async () => "granted" as NotificationPermission) };
  const e: PushEnv = {
    serviceWorker: { ready: Promise.resolve({ pushManager: manager }), controller: {} },
    Notification: notification,
    hasPushManager: true,
    ios: false,
    standalone: false,
    ...over,
  };
  return { e, manager, notification };
}

describe("pushSupport", () => {
  it("is ready with a worker, push and notifications", () => expect(pushSupport(env().e)).toBe("ready"));
  it("needs the app installed on an iPhone or iPad", () => {
    expect(pushSupport(env({ ios: true }).e)).toBe("needs-install");
    expect(pushSupport(env({ ios: true, standalone: true }).e)).toBe("ready");
  });
  it("says when notifications are blocked, unsupported, or the worker isn't running", () => {
    const blocked = env();
    blocked.notification.permission = "denied";
    expect(pushSupport(blocked.e)).toBe("blocked");
    expect(pushSupport(env({ hasPushManager: false }).e)).toBe("unsupported");
    expect(pushSupport(env({ serviceWorker: { ready: new Promise(() => {}), controller: null } }).e)).toBe("no-worker");
  });
});

describe("subscribe", () => {
  it("asks permission, subscribes with the server's key, and returns endpoint and keys", async () => {
    const { e, manager, notification } = env();
    expect(await subscribe(e, "BPk_-A")).toEqual({ endpoint: "https://fcm.googleapis.com/fcm/send/new", keys: { p256dh: "P", auth: "A" } });
    expect(notification.requestPermission).toHaveBeenCalled();
    expect(manager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: keyBytes("BPk_-A") });
  });
  it("reuses this browser's subscription", async () => {
    const existing: PushSubscriptionLike = { endpoint: "e", toJSON: () => ({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } }), unsubscribe: async () => true };
    const { e, manager } = env({}, existing);
    expect(await subscribe(e, "BPk")).toMatchObject({ endpoint: "https://fcm.googleapis.com/x" });
    expect(manager.subscribe).not.toHaveBeenCalled();
  });
  it("says so when permission isn't given", async () => {
    const { e, notification } = env();
    notification.requestPermission.mockResolvedValue("denied");
    expect(await subscribe(e, "BPk")).toEqual({ refused: expect.stringMatching(/weren't allowed/) });
  });
});

describe("keyBytes", () => {
  it("decodes URL-safe base64 without padding", () => {
    expect([...keyBytes("AQID_-8")]).toEqual([1, 2, 3, 255, 239]);
  });
});

describe("remembered device", () => {
  it("round-trips, and survives storage that throws", () => {
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
    rememberDevice("dev1", storage);
    expect(rememberedDevice(storage)).toBe("dev1");
    rememberDevice(null, storage);
    expect(rememberedDevice(storage)).toBeNull();
    const broken = { getItem: () => { throw new Error("SecurityError"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
    expect(rememberedDevice(broken)).toBeNull();
    expect(() => rememberDevice("x", broken)).not.toThrow();
  });
});
