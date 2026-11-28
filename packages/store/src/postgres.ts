import pg from "pg";
import { randomId, TokenCipher } from "./crypto";
import type { ChannelMapping, GitHubTokens, Store, UserRecord } from "./types";

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  constructor(
    connectionString: string,
    private readonly cipher: TokenCipher,
  ) {
    this.pool = new pg.Pool({ connectionString });
  }

  async markDelivery(id: string) {
    const r = await this.pool.query(
      "INSERT INTO webhook_deliveries (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [id],
    );
    return r.rowCount === 1;
  }

  async upsertUser(u: UserRecord) {
    await this.pool.query(
      `INSERT INTO github_users (github_id, login, tokens_sealed) VALUES ($1, $2, $3)
       ON CONFLICT (github_id) DO UPDATE SET login = $2, tokens_sealed = $3, updated_at = now()`,
      [u.githubId, u.login, this.cipher.seal(JSON.stringify(u.tokens))],
    );
  }

  async getUser(githubId: number) {
    const r = await this.pool.query("SELECT login, tokens_sealed FROM github_users WHERE github_id = $1", [githubId]);
    const row = r.rows[0];
    if (!row) return null;
    return { githubId, login: row.login, tokens: JSON.parse(this.cipher.open(row.tokens_sealed)) as GitHubTokens };
  }

  async createSession(githubId: number, ttlMs: number) {
    const id = randomId();
    await this.pool.query(
      "INSERT INTO sessions (session_id, github_id, expires_at) VALUES ($1, $2, now() + ($3 || ' milliseconds')::interval)",
      [id, githubId, String(ttlMs)],
    );
    return id;
  }
  async getSessionUser(id: string) {
    const r = await this.pool.query("SELECT github_id FROM sessions WHERE session_id = $1 AND expires_at > now()", [id]);
    return r.rows[0] ? Number(r.rows[0].github_id) : null;
  }
  async deleteSession(id: string) {
    await this.pool.query("DELETE FROM sessions WHERE session_id = $1", [id]);
  }

  async createLinkCode(discordUserId: string, ttlMs: number) {
    const code = randomId(16);
    await this.pool.query(
      "INSERT INTO discord_link_codes (code, discord_user_id, expires_at) VALUES ($1, $2, now() + ($3 || ' milliseconds')::interval)",
      [code, discordUserId, String(ttlMs)],
    );
    return code;
  }
  async consumeLinkCode(code: string) {
    const r = await this.pool.query(
      "DELETE FROM discord_link_codes WHERE code = $1 RETURNING discord_user_id, expires_at > now() AS valid",
      [code],
    );
    const row = r.rows[0];
    return row?.valid ? (row.discord_user_id as string) : null;
  }
  async linkDiscord(discordUserId: string, githubId: number) {
    await this.pool.query(
      `INSERT INTO discord_links (discord_user_id, github_id) VALUES ($1, $2)
       ON CONFLICT (discord_user_id) DO UPDATE SET github_id = $2, linked_at = now()`,
      [discordUserId, githubId],
    );
  }
  async githubIdForDiscord(discordUserId: string) {
    const r = await this.pool.query("SELECT github_id FROM discord_links WHERE discord_user_id = $1", [discordUserId]);
    return r.rows[0] ? Number(r.rows[0].github_id) : null;
  }

  async setChannelProject(m: ChannelMapping) {
    await this.pool.query(
      `INSERT INTO discord_channel_projects (channel_id, guild_id, project_id, owner_login, installation_id, linked_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (channel_id) DO UPDATE SET guild_id = $2, project_id = $3, owner_login = $4, installation_id = $5, linked_by = $6`,
      [m.channelId, m.guildId, m.projectId, m.owner, m.installationId, m.linkedBy],
    );
  }
  async getChannelProject(channelId: string) {
    const r = await this.pool.query("SELECT * FROM discord_channel_projects WHERE channel_id = $1", [channelId]);
    return r.rows[0] ? rowToMapping(r.rows[0]) : null;
  }
  async channelsForProject(projectId: string) {
    const r = await this.pool.query("SELECT * FROM discord_channel_projects WHERE project_id = $1", [projectId]);
    return r.rows.map(rowToMapping);
  }

  async close() {
    await this.pool.end();
  }
}

function rowToMapping(row: Record<string, any>): ChannelMapping {
  return {
    channelId: row.channel_id,
    guildId: row.guild_id,
    projectId: row.project_id,
    owner: row.owner_login,
    installationId: row.installation_id === null ? null : Number(row.installation_id),
    linkedBy: Number(row.linked_by),
  };
}
