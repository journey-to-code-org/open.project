import { request } from "./client";

export interface PushDeviceView {
  id: string;
  label: string;
  createdAt: number;
  lastSentAt: number | null;
}

export interface PushPreferencesView {
  reviewRequested: boolean;
  assigned: boolean;
  mentioned: boolean;
}

export interface PushSettings {
  /** False when the server has no VAPID keys: push is off for everyone. */
  available: boolean;
  publicKey: string | null;
  devices: PushDeviceView[];
  preferences: PushPreferencesView;
}

export function pushSettings(): Promise<PushSettings> {
  return request("GET", "/api/me/push");
}

/** Registers this browser's subscription (its endpoint and keys, from PushSubscription.toJSON()). */
export function addPushDevice(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<PushDeviceView> {
  return request("POST", "/api/me/push/devices", { endpoint: subscription.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } });
}

export function removePushDevice(id: string): Promise<void> {
  return request("DELETE", `/api/me/push/devices/${encodeURIComponent(id)}`, {});
}

export function setPushPreferences(preferences: PushPreferencesView): Promise<void> {
  return request("PUT", "/api/me/push/preferences", preferences);
}

export function sendTestPush(): Promise<{ sent: number; removed: number }> {
  return request("POST", "/api/me/push/test", {});
}
