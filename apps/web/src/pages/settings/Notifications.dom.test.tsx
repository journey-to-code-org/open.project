// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../api";
import type { PushSettings } from "../../api/push";
import type { PushEnv, PushSubscriptionLike } from "../../pwa/push-client";
import { expectNoAxeViolations } from "../../test-dom";
import { Notifications } from "./Notifications";

vi.mock("../../api", () => ({ pushSettings: vi.fn(), addPushDevice: vi.fn(), removePushDevice: vi.fn(), setPushPreferences: vi.fn(), sendTestPush: vi.fn() }));

const SETTINGS: PushSettings = {
  available: true,
  publicKey: "BPk",
  devices: [],
  preferences: { reviewRequested: true, assigned: true, mentioned: true },
};

function fakeEnv(over: Partial<PushEnv> = {}) {
  let current: PushSubscriptionLike | null = null;
  const sub: PushSubscriptionLike = {
    endpoint: "https://fcm.googleapis.com/fcm/send/x",
    toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "P", auth: "A" } }),
    unsubscribe: vi.fn(async () => ((current = null), true)),
  };
  const manager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async (_options?: { userVisibleOnly: true; applicationServerKey: Uint8Array }) => ((current = sub), sub)),
  };
  const env: PushEnv = {
    serviceWorker: { ready: Promise.resolve({ pushManager: manager }), controller: {} },
    Notification: { permission: "default", requestPermission: vi.fn(async () => "granted" as NotificationPermission) },
    hasPushManager: true,
    ios: false,
    standalone: false,
    ...over,
  };
  return { env, sub, manager };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});
afterEach(cleanup);

describe("Notifications", () => {
  it("turns notifications on for this browser, registers it, and passes axe", async () => {
    const { env, manager } = fakeEnv();
    vi.mocked(api.pushSettings).mockResolvedValue(SETTINGS);
    vi.mocked(api.addPushDevice).mockResolvedValue({ id: "dev12345", label: "Chrome on macOS", createdAt: 1, lastSentAt: null });
    const { container } = render(<Notifications env={env} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on notifications" }));
    await waitFor(() => expect(api.addPushDevice).toHaveBeenCalledWith({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "P", auth: "A" } }));
    expect(manager.subscribe).toHaveBeenCalled();
    expect(localStorage.getItem("op.push.device")).toBe("dev12345");
    await expectNoAxeViolations(container);
  });

  it("shows this browser as on, and turns it off: unsubscribes and removes the device", async () => {
    const { env, manager, sub } = fakeEnv();
    await manager.subscribe({ userVisibleOnly: true, applicationServerKey: new Uint8Array() });
    localStorage.setItem("op.push.device", "dev12345");
    vi.mocked(api.pushSettings).mockResolvedValue({ ...SETTINGS, devices: [{ id: "dev12345", label: "Chrome on macOS", createdAt: 1, lastSentAt: null }] });
    render(<Notifications env={env} />);
    expect(await screen.findByText("This browser", { selector: ".pill" })).toBeTruthy();
    expect(screen.getByText("Notifications are on here.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Turn off here" }));
    await waitFor(() => expect(api.removePushDevice).toHaveBeenCalledWith("dev12345"));
    expect(sub.unsubscribe).toHaveBeenCalled();
    expect(localStorage.getItem("op.push.device")).toBeNull();
  });

  it("saves a switch", async () => {
    vi.mocked(api.pushSettings).mockResolvedValue(SETTINGS);
    render(<Notifications env={fakeEnv().env} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Mentions/ }));
    await waitFor(() => expect(api.setPushPreferences).toHaveBeenCalledWith({ reviewRequested: true, assigned: true, mentioned: false }));
  });

  it("removes another device and sends a test", async () => {
    vi.mocked(api.pushSettings).mockResolvedValue({ ...SETTINGS, devices: [{ id: "devphone1", label: "Safari on iOS", createdAt: 1, lastSentAt: null }] });
    vi.mocked(api.sendTestPush).mockResolvedValue({ sent: 1, removed: 0 });
    render(<Notifications env={fakeEnv().env} />);
    fireEvent.click(await screen.findByRole("button", { name: "Send a test notification" }));
    expect(await screen.findByText("Test sent to 1 device.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove Safari on iOS" }));
    await waitFor(() => expect(api.removePushDevice).toHaveBeenCalledWith("devphone1"));
  });

  it("says when push isn't set up, when the app must be installed on iPhone, and when permission was refused", async () => {
    vi.mocked(api.pushSettings).mockResolvedValue({ ...SETTINGS, available: false, publicKey: null });
    render(<Notifications env={fakeEnv().env} />);
    expect(await screen.findByText(/aren't set up on this server/)).toBeTruthy();
    cleanup();

    vi.mocked(api.pushSettings).mockResolvedValue(SETTINGS);
    render(<Notifications env={fakeEnv({ ios: true }).env} />);
    expect(await screen.findByText(/add open.project to your Home Screen first/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
    cleanup();

    const denied = fakeEnv();
    vi.mocked(denied.env.Notification!.requestPermission).mockResolvedValue("denied");
    render(<Notifications env={denied.env} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on notifications" }));
    expect(await screen.findByText(/weren't allowed/, { selector: "p.error" })).toBeTruthy();
    expect(api.addPushDevice).not.toHaveBeenCalled();
  });
});
