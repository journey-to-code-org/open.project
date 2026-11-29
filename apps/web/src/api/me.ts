import { request } from "./client";

export function me(): Promise<{ githubId: number; login: string | null }> {
  return request("GET", "/api/me");
}

export function logout(): Promise<void> {
  return request("POST", "/auth/logout");
}

/** The Discord account waiting to be linked in this browser after a /link sign-in. */
export function pendingDiscordLink(): Promise<{ discordUserId: string }> {
  return request("GET", "/auth/link/pending");
}

/** Links the waiting Discord account to the signed-in GitHub account. Nothing is linked until this runs. */
export function confirmDiscordLink(): Promise<{ linked: true; discordUserId: string }> {
  return request("POST", "/auth/link/confirm");
}

export function cancelDiscordLink(): Promise<void> {
  return request("POST", "/auth/link/cancel");
}

/**
 * An owner notice as the server sends it. There is no channel id and no project title: the server never sends
 * either, so the notice names the project by its owner and number only.
 */
export interface OwnerNoticeView {
  id: number;
  kind: "discord-unmapped" | "discord-titles-off" | "chat-titles-off";
  createdAt: number;
  project: { owner: string; number: number } | null;
}

/** The signed-in person's notices about channels they linked (DESIGN.md 2.4). */
export function ownerNotices(): Promise<{ notices: OwnerNoticeView[] }> {
  return request("GET", "/api/me/notices");
}

/** Dismisses the owner notices with these ids, sent in a JSON body. Titles that were already off stay off. */
export function dismissOwnerNotices(ids: number[]): Promise<void> {
  return request("POST", "/api/me/notices/dismiss", { ids });
}
