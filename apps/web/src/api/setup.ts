import { request } from "./client";

/** The signed-in person's setup checklist (GET /api/me/setup). */
export interface SetupStatus {
  accounts: { login: string; kind: "user" | "organization"; installed: boolean }[];
  appInstallUrl: string | null;
  discord: { available: boolean; linked: boolean };
  slack: { available: boolean; linked: boolean };
  teams: { available: boolean; linked: boolean };
  trackers: { provider: "jira" | "linear" | "bridge"; linked: boolean }[];
  push: { available: boolean; devices: number };
}

export function setupStatus(): Promise<SetupStatus> {
  return request("GET", "/api/me/setup");
}
