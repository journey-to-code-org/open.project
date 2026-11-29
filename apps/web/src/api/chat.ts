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
