// Chat channel mappings for a project (DESIGN.md 4.8 and 5.9). The page UI is WP-WEB-PROJECTS'.
import { path, request } from "./client";

export interface ChatChannelView {
  id: string;
  platform: "slack" | "teams";
  createdAt: number;
}

/** The project's Slack and Teams channels. Webhook URLs are never returned. */
export async function listChatChannels(projectId: string): Promise<{ channels: ChatChannelView[] }> {
  const channels = await request<ChatChannelView[]>("GET", `/api/chat/channels?projectId=${encodeURIComponent(projectId)}`);
  return { channels };
}

/** The webhook URL is validated by the server and sealed before storage. It is never returned. */
export function createChatChannel(projectId: string, input: { platform: "slack" | "teams"; webhookUrl: string }): Promise<{ id: string }> {
  return request<{ id: string }>("POST", "/api/chat/channels", { platform: input.platform, webhookUrl: input.webhookUrl, projectId });
}

/**
 * Removes a channel. The server checks access against the channel's own project, so `projectId` is not sent;
 * it stays in the signature for callers that already pass it.
 */
export function deleteChatChannel(_projectId: string, channelId: string): Promise<void> {
  return request<void>("DELETE", path("/api/chat/channels/:id", { id: channelId }));
}

// ---- inbound commands (D18): chat accounts and Teams endpoints ----

export interface ChatIdentityView {
  platform: "slack" | "teams";
  /** "<workspace id>:<user id>" */
  externalUserId: string;
  linkedAt: number;
}

export interface TeamsEndpointView {
  id: string;
  label: string;
  /** The callback URL to paste into Teams' outgoing webhook dialog. */
  url: string;
  hasToken: boolean;
  createdAt: number;
}

/** A one-time code to type in Slack or Teams as "link CODE". It works once, for 10 minutes. */
export function createChatLinkCode(): Promise<{ code: string; expiresInMinutes: number }> {
  return request("POST", "/api/chat/link-code", {});
}

export function chatIdentities(): Promise<{ identities: ChatIdentityView[] }> {
  return request("GET", "/api/chat/identities");
}

export function unlinkChatIdentity(platform: "slack" | "teams", externalUserId: string): Promise<void> {
  return request("POST", "/api/chat/identities/unlink", { platform, externalUserId });
}

export function teamsEndpoints(): Promise<{ endpoints: TeamsEndpointView[] }> {
  return request("GET", "/api/chat/teams-endpoints");
}

export function createTeamsEndpoint(label: string): Promise<TeamsEndpointView> {
  return request("POST", "/api/chat/teams-endpoints", { label });
}

/** The security token Teams shows after the webhook is created. Sealed by the server and never returned. */
export function setTeamsEndpointToken(id: string, securityToken: string): Promise<void> {
  return request("PUT", path("/api/chat/teams-endpoints/:id/token", { id }), { securityToken });
}

export function deleteTeamsEndpoint(id: string): Promise<void> {
  return request("DELETE", path("/api/chat/teams-endpoints/:id", { id }));
}
