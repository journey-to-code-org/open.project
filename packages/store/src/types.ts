/**
 * The application database holds ONLY what GitHub can't: identities, channel mappings,
 * webhook delivery state. Never projects, issues, discussions or PRs (ADR 0001).
 */

export interface GitHubTokens {
  accessToken: string;
  /** Epoch ms. null when the GitHub App has token expiry turned off. */
  accessTokenExpiresAt: number | null;
  refreshToken: string | null;
  refreshTokenExpiresAt: number | null;
}

export interface UserRecord {
  githubId: number;
  login: string;
  tokens: GitHubTokens;
}

export interface ChannelMapping {
  channelId: string;
  guildId: string;
  projectId: string;
  /** Project owner login, used to route events. */
  owner: string;
  installationId: number | null;
  linkedBy: number;
}

export interface Store {
  // Webhook idempotency (implements sync's DeliveryLedger)
  markDelivery(deliveryId: string): Promise<boolean>;

  // GitHub identities
  upsertUser(user: UserRecord): Promise<void>;
  getUser(githubId: number): Promise<UserRecord | null>;

  // Web sessions
  createSession(githubId: number, ttlMs: number): Promise<string>;
  getSessionUser(sessionId: string): Promise<number | null>;
  deleteSession(sessionId: string): Promise<void>;

  // Discord ↔ GitHub identity linking (plan §8.3)
  createLinkCode(discordUserId: string, ttlMs: number): Promise<string>;
  consumeLinkCode(code: string): Promise<string | null>;
  linkDiscord(discordUserId: string, githubId: number): Promise<void>;
  githubIdForDiscord(discordUserId: string): Promise<number | null>;

  // Discord channel ↔ GitHub project
  setChannelProject(mapping: ChannelMapping): Promise<void>;
  getChannelProject(channelId: string): Promise<ChannelMapping | null>;
  channelsForProject(projectId: string): Promise<ChannelMapping[]>;

  close(): Promise<void>;
}
