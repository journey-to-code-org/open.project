import pg from "pg";
import { chatLinkCode, hashSecret, normalizeChatLinkCode, randomId, TokenCipher } from "./crypto";
import { SCHEDULE_CLAIM_MS } from "./constants";
import type {
  AutomationRule,
  AutomationRun,
  CalendarFeedInfo,
  CalendarFeedSources,
  ChannelFlags,
  ChannelMapping,
  ChannelRepo,
  ChatChannel,
  ChatInboundChannel,
  ChatPlatform,
  ClaimJobsOptions,
  DiscordSchedule,
  GitHubTokens,
  OutboxEvent,
  OwnerNotice,
  Store,
  TeamsEndpoint,
  ColumnLimit,
  TrackerCommentDirection,
  PushCategory,
  PushDevice,
  PushPreferences,
  PushTarget,
  TrackerAccount,
  TrackerCategory,
  TrackerLink,
  TrackerLinkCodeInfo,
  TrackerProvider,
  UserRecord,
} from "./types";
import { CalendarFeedLimitError, MAX_PUSH_DEVICES } from "./types";

const DAY_MS = 86_400_000;
/** How long a pending tracker creation waits for its creator to link an account (ADR 0012). */
const TRACKER_PENDING_DAYS = 7;
/** The most owner notices one person's list returns, newest first (DESIGN.md 3.9). */
const OWNER_NOTICE_LIMIT = 50;
const MAX_ERROR_CHARS = 500;
const UNLINK_REASON = "The creator unlinked Discord";
/** Every calendar feed read lists these columns, and never token_hash. A constant: it is never user input. */
const CALENDAR_FEED_COLUMNS = "id, github_id, label, repos, boards, created_at, updated_at";

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  /**
   * @param poolConfig Extra pg pool settings. Tests use it to point the store at a private schema.
   */
  constructor(
    connectionString: string,
    private readonly cipher: TokenCipher,
    poolConfig: Omit<pg.PoolConfig, "connectionString"> = {},
  ) {
    this.pool = new pg.Pool({ ...poolConfig, connectionString });
    // An idle client can fail (for example, when the server restarts). Without a listener that
    // error is emitted on the pool and crashes the process. Log the message only: it has no secrets.
    this.pool.on("error", (err) => {
      console.error(`postgres pool error: ${err.message}`);
    });
  }

  // ---- Delivery ledger and outbox (DESIGN.md 6.2) ----

  async knownDeliveries(deliveryIds: string[]): Promise<Set<string>> {
    if (deliveryIds.length === 0) return new Set();
    const r = await this.pool.query("SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = ANY($1::text[])", [deliveryIds]);
    return new Set(r.rows.map((row) => row.delivery_id as string));
  }

  async enqueueEvent(input: { deliveryId: string; eventName: string; event: OutboxEvent; sinks: string[]; now: number }): Promise<boolean> {
    const e = input.event;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const delivery = await client.query(
        "INSERT INTO webhook_deliveries (delivery_id, event_name, received_at) VALUES ($1, $2, $3) ON CONFLICT (delivery_id) DO NOTHING",
        [input.deliveryId, input.eventName, new Date(input.now)],
      );
      if (delivery.rowCount !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
      for (const sink of new Set(input.sinks)) {
        await client.query(
          `INSERT INTO outbox_jobs (delivery_id, sink, kind, subject, action, owner_login, installation_id, node_id,
             project_node_id, content_node_id, repository_node_id, head_sha, next_attempt_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, $13)
           ON CONFLICT (delivery_id, sink) DO NOTHING`,
          [
            input.deliveryId,
            sink,
            e.kind,
            e.subject,
            e.action,
            e.owner,
            e.installationId,
            e.nodeId,
            e.projectNodeId,
            e.contentNodeId,
            e.repositoryNodeId,
            e.headSha,
            new Date(input.now),
          ],
        );
      }
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async claimJobs(o: ClaimJobsOptions): Promise<{ id: string; sink: string; attempts: number; event: OutboxEvent }[]> {
    const r = await this.pool.query(
      `WITH due AS (
         SELECT id FROM outbox_jobs
         WHERE ((status = 'pending' AND next_attempt_at <= $1::timestamptz)
            OR (status = 'running' AND locked_until <= $1::timestamptz))
           AND ($4::text IS NULL OR sink = $4::text)
           AND NOT (sink = ANY($5::text[]))
         ORDER BY next_attempt_at, id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE outbox_jobs j
       SET status = 'running', attempts = j.attempts + 1, locked_until = $3::timestamptz, updated_at = $1::timestamptz
       FROM due
       WHERE j.id = due.id
       RETURNING j.*`,
      [new Date(o.now), o.limit, new Date(o.now + o.leaseMs), o.sink ?? null, o.excludeSinks ?? []],
    );
    return r.rows
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((row) => ({
        id: String(row.id),
        sink: row.sink as string,
        attempts: Number(row.attempts),
        event: {
          deliveryId: row.delivery_id,
          kind: row.kind,
          subject: row.subject,
          action: row.action,
          installationId: row.installation_id === null ? null : Number(row.installation_id),
          owner: row.owner_login,
          nodeId: row.node_id,
          projectNodeId: row.project_node_id,
          contentNodeId: row.content_node_id,
          repositoryNodeId: row.repository_node_id,
          headSha: row.head_sha,
        } satisfies OutboxEvent,
      }));
  }

  async completeJob(id: string) {
    await this.pool.query("UPDATE outbox_jobs SET status = 'done', locked_until = NULL, updated_at = now() WHERE id = $1", [id]);
  }

  async failJob(id: string, o: { error: string; nextAttemptAt: number; dead: boolean }) {
    const error = o.error.slice(0, MAX_ERROR_CHARS);
    if (o.dead) {
      await this.pool.query("UPDATE outbox_jobs SET status = 'dead', locked_until = NULL, last_error = $2, updated_at = now() WHERE id = $1", [id, error]);
      return;
    }
    await this.pool.query(
      "UPDATE outbox_jobs SET status = 'pending', next_attempt_at = $2, locked_until = NULL, last_error = $3, updated_at = now() WHERE id = $1",
      [id, new Date(o.nextAttemptAt), error],
    );
  }

  // ---- Identities and sessions ----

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
      [hashSecret(id), githubId, String(ttlMs)],
    );
    return id;
  }
  async getSessionUser(id: string) {
    const r = await this.pool.query("SELECT github_id FROM sessions WHERE session_id = $1 AND expires_at > now()", [hashSecret(id)]);
    return r.rows[0] ? Number(r.rows[0].github_id) : null;
  }
  async deleteSession(id: string) {
    await this.pool.query("DELETE FROM sessions WHERE session_id = $1", [hashSecret(id)]);
  }

  // ---- Slack and Teams linking and command channels (D18) ----

  async createChatLinkCode(githubId: number, ttlMs: number) {
    const code = chatLinkCode();
    await this.pool.query(
      "INSERT INTO chat_link_codes (code, github_id, expires_at) VALUES ($1, $2, now() + ($3 || ' milliseconds')::interval)",
      [hashSecret(code), githubId, String(ttlMs)],
    );
    return code;
  }
  async consumeChatLinkCode(code: string) {
    const r = await this.pool.query("DELETE FROM chat_link_codes WHERE code = $1 RETURNING github_id, expires_at > now() AS valid", [
      hashSecret(normalizeChatLinkCode(code)),
    ]);
    const row = r.rows[0];
    return row?.valid ? Number(row.github_id) : null;
  }
  async linkChatIdentity(platform: ChatPlatform, externalUserId: string, githubId: number) {
    await this.pool.query(
      `INSERT INTO chat_identity_links (platform, external_user_id, github_id) VALUES ($1, $2, $3)
       ON CONFLICT (platform, external_user_id) DO UPDATE SET github_id = $3, linked_at = now()`,
      [platform, externalUserId, githubId],
    );
  }
  async githubIdForChatIdentity(platform: ChatPlatform, externalUserId: string) {
    const r = await this.pool.query("SELECT github_id FROM chat_identity_links WHERE platform = $1 AND external_user_id = $2", [platform, externalUserId]);
    return r.rows[0] ? Number(r.rows[0].github_id) : null;
  }
  async unlinkChatIdentity(platform: ChatPlatform, externalUserId: string) {
    await this.inTransaction(async (client) => {
      const removed = await client.query("DELETE FROM chat_identity_links WHERE platform = $1 AND external_user_id = $2 RETURNING github_id", [platform, externalUserId]);
      if (removed.rowCount !== 1) return;
      await client.query("DELETE FROM chat_inbound_channels WHERE platform = $1 AND linked_by = $2", [platform, Number(removed.rows[0].github_id)]);
    });
  }
  async chatIdentitiesFor(githubId: number) {
    const r = await this.pool.query(
      "SELECT platform, external_user_id, linked_at FROM chat_identity_links WHERE github_id = $1 ORDER BY linked_at, platform, external_user_id",
      [githubId],
    );
    return r.rows.map((row) => ({ platform: row.platform as ChatPlatform, externalUserId: row.external_user_id as string, linkedAt: new Date(row.linked_at).getTime() }));
  }
  async setChatInboundChannel(c: ChatInboundChannel) {
    await this.pool.query(
      `INSERT INTO chat_inbound_channels (platform, workspace_id, channel_id, project_node_id, owner_login, linked_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (platform, workspace_id, channel_id)
       DO UPDATE SET project_node_id = $4, owner_login = $5, linked_by = $6, created_at = now()`,
      [c.platform, c.workspaceId, c.channelId, c.projectNodeId, c.owner, c.linkedBy],
    );
  }
  async getChatInboundChannel(platform: ChatPlatform, workspaceId: string, channelId: string) {
    const r = await this.pool.query(
      "SELECT project_node_id, owner_login, linked_by FROM chat_inbound_channels WHERE platform = $1 AND workspace_id = $2 AND channel_id = $3",
      [platform, workspaceId, channelId],
    );
    const row = r.rows[0];
    return row ? { platform, workspaceId, channelId, projectNodeId: row.project_node_id as string, owner: row.owner_login as string, linkedBy: Number(row.linked_by) } : null;
  }
  async addPushDevice(input: { githubId: number; endpoint: string; keys: { p256dh: string; auth: string }; label: string }): Promise<PushDevice> {
    const endpointHash = hashSecret(input.endpoint);
    const sealed = this.cipher.seal(JSON.stringify({ endpoint: input.endpoint, keys: { p256dh: input.keys.p256dh, auth: input.keys.auth } }));
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialises registrations per person, so the cap below holds when two arrive at once.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('push_devices'), $1::int)", [input.githubId % 2147483647]);
      const r = await client.query(
        `INSERT INTO push_devices (id, github_id, endpoint_hash, subscription_sealed, label) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (endpoint_hash) DO UPDATE SET github_id = EXCLUDED.github_id, subscription_sealed = EXCLUDED.subscription_sealed, label = EXCLUDED.label
         RETURNING id, github_id, label, created_at, last_sent_at`,
        [randomId(18), input.githubId, endpointHash, sealed, input.label],
      );
      await client.query(
        `DELETE FROM push_devices WHERE id IN (
           SELECT id FROM push_devices WHERE github_id = $1 AND id <> $2 ORDER BY created_at DESC, id DESC OFFSET $3)`,
        [input.githubId, r.rows[0].id, MAX_PUSH_DEVICES - 1],
      );
      await client.query("COMMIT");
      return rowToPushDevice(r.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
  async pushDevices(githubId: number): Promise<PushDevice[]> {
    const r = await this.pool.query("SELECT id, github_id, label, created_at, last_sent_at FROM push_devices WHERE github_id = $1 ORDER BY created_at, id", [githubId]);
    return r.rows.map(rowToPushDevice);
  }
  async pushTargets(githubId: number): Promise<PushTarget[]> {
    const r = await this.pool.query(
      "SELECT id, github_id, label, created_at, last_sent_at, subscription_sealed FROM push_devices WHERE github_id = $1 ORDER BY created_at, id",
      [githubId],
    );
    return r.rows.map((row) => {
      const sub = JSON.parse(this.cipher.open(row.subscription_sealed)) as { endpoint: string; keys: { p256dh: string; auth: string } };
      return { ...rowToPushDevice(row), endpoint: sub.endpoint, keys: sub.keys };
    });
  }
  async removePushDevice(githubId: number | null, id: string): Promise<boolean> {
    const r =
      githubId === null
        ? await this.pool.query("DELETE FROM push_devices WHERE id = $1", [id])
        : await this.pool.query("DELETE FROM push_devices WHERE id = $1 AND github_id = $2", [id, githubId]);
    return r.rowCount === 1;
  }
  async markPushSent(id: string, at: number): Promise<void> {
    await this.pool.query("UPDATE push_devices SET last_sent_at = $2 WHERE id = $1", [id, new Date(at)]);
  }
  async pushPreferences(githubId: number): Promise<PushPreferences> {
    const r = await this.pool.query("SELECT review_requested, assigned, mentioned FROM push_preferences WHERE github_id = $1", [githubId]);
    const row = r.rows[0];
    return row ? { reviewRequested: row.review_requested, assigned: row.assigned, mentioned: row.mentioned } : { reviewRequested: true, assigned: true, mentioned: true };
  }
  async setPushPreferences(githubId: number, p: PushPreferences): Promise<void> {
    await this.pool.query(
      `INSERT INTO push_preferences (github_id, review_requested, assigned, mentioned) VALUES ($1, $2, $3, $4)
       ON CONFLICT (github_id) DO UPDATE SET review_requested = EXCLUDED.review_requested, assigned = EXCLUDED.assigned, mentioned = EXCLUDED.mentioned`,
      [githubId, p.reviewRequested, p.assigned, p.mentioned],
    );
  }
  async pushRecipients(githubIds: number[], category: PushCategory): Promise<number[]> {
    if (githubIds.length === 0) return [];
    const column = category === "review_requested" ? "review_requested" : category === "assigned" ? "assigned" : "mentioned";
    const r = await this.pool.query(
      `SELECT DISTINCT d.github_id FROM push_devices d LEFT JOIN push_preferences p ON p.github_id = d.github_id
       WHERE d.github_id = ANY($1::bigint[]) AND COALESCE(p.${column}, true) ORDER BY d.github_id`,
      [githubIds],
    );
    return r.rows.map((row) => Number(row.github_id));
  }
  async githubIdsForLogins(logins: string[]): Promise<number[]> {
    if (logins.length === 0) return [];
    const r = await this.pool.query("SELECT github_id FROM github_users WHERE lower(login) = ANY($1::text[]) ORDER BY github_id", [logins.map((l) => l.toLowerCase())]);
    return r.rows.map((row) => Number(row.github_id));
  }

  async claimTrackerComment(linkId: string, direction: TrackerCommentDirection, sourceId: string): Promise<boolean> {
    const r = await this.pool.query(
      "INSERT INTO tracker_comment_syncs (link_id, direction, source_id) VALUES ($1, $2, $3) ON CONFLICT (link_id, direction, source_id) DO NOTHING",
      [linkId, direction, sourceId],
    );
    return r.rowCount === 1;
  }
  async releaseTrackerComment(linkId: string, direction: TrackerCommentDirection, sourceId: string): Promise<void> {
    await this.pool.query("DELETE FROM tracker_comment_syncs WHERE link_id = $1 AND direction = $2 AND source_id = $3", [linkId, direction, sourceId]);
  }

  async columnLimits(projectNodeId: string): Promise<ColumnLimit[]> {
    const r = await this.pool.query(
      "SELECT project_node_id, field_id, option_id, wip_limit, set_by FROM project_column_limits WHERE project_node_id = $1 ORDER BY field_id, option_id",
      [projectNodeId],
    );
    return r.rows.map((row) => ({ projectNodeId: row.project_node_id, fieldId: row.field_id, optionId: row.option_id, limit: row.wip_limit, setBy: Number(row.set_by) }));
  }
  async setColumnLimit(input: { projectNodeId: string; fieldId: string; optionId: string; limit: number | null; setBy: number }): Promise<void> {
    if (input.limit === null) {
      await this.pool.query("DELETE FROM project_column_limits WHERE project_node_id = $1 AND field_id = $2 AND option_id = $3", [input.projectNodeId, input.fieldId, input.optionId]);
      return;
    }
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 999) throw new RangeError("A column limit is a whole number from 1 to 999");
    await this.pool.query(
      `INSERT INTO project_column_limits (project_node_id, field_id, option_id, wip_limit, set_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (project_node_id, field_id, option_id) DO UPDATE SET wip_limit = EXCLUDED.wip_limit, set_by = EXCLUDED.set_by, updated_at = now()`,
      [input.projectNodeId, input.fieldId, input.optionId, input.limit, input.setBy],
    );
  }
  async createTeamsEndpoint(e: { label: string; createdBy: number }) {
    const r = await this.pool.query(
      "INSERT INTO teams_inbound_endpoints (id, label, created_by) VALUES ($1, $2, $3) RETURNING id, label, secret_sealed, created_by, created_at",
      [randomId(18), e.label, e.createdBy],
    );
    return rowToTeamsEndpoint(r.rows[0]);
  }
  async getTeamsEndpoint(id: string) {
    const r = await this.pool.query("SELECT id, label, secret_sealed, created_by, created_at FROM teams_inbound_endpoints WHERE id = $1", [id]);
    return r.rows[0] ? rowToTeamsEndpoint(r.rows[0]) : null;
  }
  async listTeamsEndpoints(createdBy: number) {
    const r = await this.pool.query(
      "SELECT id, label, secret_sealed, created_by, created_at FROM teams_inbound_endpoints WHERE created_by = $1 ORDER BY created_at, id",
      [createdBy],
    );
    return r.rows.map(rowToTeamsEndpoint);
  }
  async setTeamsEndpointSecret(createdBy: number, id: string, secretSealed: string) {
    const r = await this.pool.query("UPDATE teams_inbound_endpoints SET secret_sealed = $3 WHERE id = $2 AND created_by = $1", [createdBy, id, secretSealed]);
    return r.rowCount === 1;
  }
  async deleteTeamsEndpoint(createdBy: number, id: string) {
    const r = await this.pool.query("DELETE FROM teams_inbound_endpoints WHERE id = $2 AND created_by = $1", [createdBy, id]);
    return r.rowCount === 1;
  }

  // ---- Discord linking ----

  async createLinkCode(discordUserId: string, ttlMs: number) {
    const code = randomId(16);
    await this.pool.query(
      "INSERT INTO discord_link_codes (code, discord_user_id, expires_at) VALUES ($1, $2, now() + ($3 || ' milliseconds')::interval)",
      [hashSecret(code), discordUserId, String(ttlMs)],
    );
    return code;
  }
  async consumeLinkCode(code: string) {
    const r = await this.pool.query("DELETE FROM discord_link_codes WHERE code = $1 RETURNING discord_user_id, expires_at > now() AS valid", [
      hashSecret(code),
    ]);
    const row = r.rows[0];
    return row?.valid ? (row.discord_user_id as string) : null;
  }
  async peekLinkCode(code: string) {
    const r = await this.pool.query("SELECT discord_user_id FROM discord_link_codes WHERE code = $1 AND expires_at > now()", [hashSecret(code)]);
    return r.rows[0] ? (r.rows[0].discord_user_id as string) : null;
  }
  async linkDiscord(discordUserId: string, githubId: number) {
    await this.pool.query(
      `INSERT INTO discord_links (discord_user_id, github_id) VALUES ($1, $2)
       ON CONFLICT (discord_user_id) DO UPDATE SET github_id = $2, linked_at = now()`,
      [discordUserId, githubId],
    );
  }
  async hasDiscordLink(githubId: number): Promise<boolean> {
    const r = await this.pool.query("SELECT 1 FROM discord_links WHERE github_id = $1 LIMIT 1", [githubId]);
    return (r.rowCount ?? 0) > 0;
  }
  async githubIdForDiscord(discordUserId: string) {
    const r = await this.pool.query("SELECT github_id FROM discord_links WHERE discord_user_id = $1", [discordUserId]);
    return r.rows[0] ? Number(r.rows[0].github_id) : null;
  }
  async unlinkDiscord(discordUserId: string) {
    await this.inTransaction(async (client) => {
      const removed = await client.query("DELETE FROM discord_links WHERE discord_user_id = $1 RETURNING github_id", [discordUserId]);
      if (removed.rowCount !== 1) return;
      const githubId = Number(removed.rows[0].github_id);
      // The person's channel project mappings go, with their flags, so a removed mapping is never checked again (F8-unlink).
      await client.query("DELETE FROM discord_channel_projects WHERE linked_by = $1", [githubId]);
      // Repository mappings have no flags. They go too, so PR notices stop reading as the unlinked person.
      await client.query("DELETE FROM discord_channel_repos WHERE linked_by = $1", [githubId]);
      await client.query("UPDATE discord_schedules SET enabled = false, disabled_reason = $2 WHERE created_by = $1", [githubId, UNLINK_REASON]);
    });
  }

  // ---- Discord channels ----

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
    const r = await this.pool.query("SELECT * FROM discord_channel_projects WHERE project_id = $1 ORDER BY channel_id", [projectId]);
    return r.rows.map(rowToMapping);
  }
  async clearChannelProject(channelId: string) {
    await this.pool.query("DELETE FROM discord_channel_projects WHERE channel_id = $1", [channelId]);
  }

  async setChannelRepo(r: ChannelRepo) {
    await this.pool.query(
      `INSERT INTO discord_channel_repos (channel_id, repository_full_name, repository_node_id, default_category_id, linked_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (channel_id, repository_full_name)
       DO UPDATE SET repository_node_id = $3, default_category_id = $4, linked_by = $5`,
      [r.channelId, r.repositoryFullName, r.repositoryNodeId, r.defaultCategoryId, r.linkedBy],
    );
  }
  async removeChannelRepo(channelId: string, repositoryFullName: string) {
    await this.pool.query("DELETE FROM discord_channel_repos WHERE channel_id = $1 AND repository_full_name = $2", [channelId, repositoryFullName]);
  }
  async reposForChannel(channelId: string): Promise<ChannelRepo[]> {
    const r = await this.pool.query("SELECT * FROM discord_channel_repos WHERE channel_id = $1 ORDER BY repository_full_name", [channelId]);
    return r.rows.map(rowToChannelRepo);
  }
  async channelsForRepo(repositoryNodeId: string): Promise<ChannelRepo[]> {
    const r = await this.pool.query("SELECT * FROM discord_channel_repos WHERE repository_node_id = $1 ORDER BY channel_id", [repositoryNodeId]);
    return r.rows.map(rowToChannelRepo);
  }

  // ---- Discord schedules ----

  async upsertSchedule(s: DiscordSchedule) {
    await this.pool.query(
      `INSERT INTO discord_schedules (id, channel_id, kind, local_time, timezone, created_by, enabled, next_run_at, last_run_at, disabled_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET channel_id = $2, kind = $3, local_time = $4, timezone = $5, created_by = $6,
         enabled = $7, next_run_at = $8, last_run_at = $9, disabled_reason = $10`,
      [
        s.id,
        s.channelId,
        s.kind,
        s.localTime,
        s.timezone,
        s.createdBy,
        s.enabled,
        new Date(s.nextRunAt),
        s.lastRunAt === null ? null : new Date(s.lastRunAt),
        s.disabledReason ?? null,
      ],
    );
  }
  async deleteSchedule(id: string) {
    await this.pool.query("DELETE FROM discord_schedules WHERE id = $1", [id]);
  }
  async finishScheduleRun(id: string, leaseNextRunAt: number, patch: { nextRunAt: number; lastRunAt?: number; disabledReason?: string }) {
    const r = await this.pool.query(
      `UPDATE discord_schedules SET next_run_at = $3::timestamptz,
         last_run_at = COALESCE($4::timestamptz, last_run_at),
         enabled = CASE WHEN $5::text IS NULL THEN enabled ELSE false END,
         disabled_reason = COALESCE($5::text, disabled_reason)
       WHERE id = $1 AND enabled AND next_run_at = $2::timestamptz`,
      [id, new Date(leaseNextRunAt), new Date(patch.nextRunAt), patch.lastRunAt === undefined ? null : new Date(patch.lastRunAt), patch.disabledReason ?? null],
    );
    return r.rowCount === 1;
  }
  async schedulesForChannel(channelId: string): Promise<DiscordSchedule[]> {
    const r = await this.pool.query("SELECT * FROM discord_schedules WHERE channel_id = $1 ORDER BY id", [channelId]);
    return r.rows.map(rowToSchedule);
  }
  async schedulesForCreator(githubId: number): Promise<DiscordSchedule[]> {
    const r = await this.pool.query("SELECT * FROM discord_schedules WHERE created_by = $1 ORDER BY id", [githubId]);
    return r.rows.map(rowToSchedule);
  }
  /**
   * Claims due, enabled schedules. Each claim moves next_run_at to now + SCHEDULE_CLAIM_MS, so a second
   * tick does not claim the same schedule. The runner then writes the real next run with upsertSchedule.
   * The returned nextRunAt is that lease end.
   */
  async claimDueSchedules(now: number, limit: number): Promise<DiscordSchedule[]> {
    const r = await this.pool.query(
      `WITH due AS (
         SELECT id FROM discord_schedules
         WHERE enabled AND next_run_at <= $1::timestamptz
         ORDER BY next_run_at, id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE discord_schedules s SET next_run_at = $3::timestamptz
       FROM due WHERE s.id = due.id
       RETURNING s.*`,
      [new Date(now), limit, new Date(now + SCHEDULE_CLAIM_MS)],
    );
    return r.rows.sort((a, b) => String(a.id).localeCompare(String(b.id))).map(rowToSchedule);
  }

  // ---- Mapping flags and listing ----

  async setChannelFlags(f: { kind: "discord" | "chat"; id: string; titlesDisabled: boolean; failureCount: number; ownerNoticePending: boolean }) {
    const table = f.kind === "discord" ? "discord_channel_projects" : "chat_channel_projects";
    const key = f.kind === "discord" ? "channel_id" : "id";
    await this.pool.query(
      `UPDATE ${table} SET titles_disabled = $2, failure_count = $3, owner_notice_pending = $4 WHERE ${key} = $1`,
      [f.id, f.titlesDisabled, f.failureCount, f.ownerNoticePending],
    );
  }
  /** Writes only the failure count. The other flags are left as they are. A mapping that does not exist is a no-op. */
  async setChannelFailureCount(kind: "discord" | "chat", id: string, failureCount: number): Promise<void> {
    const table = kind === "discord" ? "discord_channel_projects" : "chat_channel_projects";
    const key = kind === "discord" ? "channel_id" : "id";
    await this.pool.query(`UPDATE ${table} SET failure_count = $2 WHERE ${key} = $1`, [id, failureCount]);
  }
  /** Titles off and an owner notice pending, only while titles are on. Resolves true when this call made the change. */
  async markChannelTitlesOff(kind: "discord" | "chat", id: string): Promise<boolean> {
    const table = kind === "discord" ? "discord_channel_projects" : "chat_channel_projects";
    const key = kind === "discord" ? "channel_id" : "id";
    const r = await this.pool.query(
      `UPDATE ${table} SET titles_disabled = true, owner_notice_pending = true WHERE ${key} = $1 AND titles_disabled = false`,
      [id],
    );
    return (r.rowCount ?? 0) > 0;
  }
  /** Writes only the owner-notice pending flag. The other flags are left as they are. A mapping that does not exist is a no-op. */
  async setChannelOwnerNoticePending(kind: "discord" | "chat", id: string, pending: boolean): Promise<void> {
    const table = kind === "discord" ? "discord_channel_projects" : "chat_channel_projects";
    const key = kind === "discord" ? "channel_id" : "id";
    await this.pool.query(`UPDATE ${table} SET owner_notice_pending = $2 WHERE ${key} = $1`, [id, pending]);
  }

  async getChannelFlags(kind: "discord" | "chat", id: string): Promise<ChannelFlags | null> {
    const table = kind === "discord" ? "discord_channel_projects" : "chat_channel_projects";
    const key = kind === "discord" ? "channel_id" : "id";
    const r = await this.pool.query(`SELECT titles_disabled, failure_count, owner_notice_pending FROM ${table} WHERE ${key} = $1`, [id]);
    const row = r.rows[0];
    if (!row) return null;
    return { titlesDisabled: row.titles_disabled === true, failureCount: Number(row.failure_count), ownerNoticePending: row.owner_notice_pending === true };
  }
  async listAllMappings(): Promise<{ kind: "discord" | "chat"; id: string; projectNodeId: string | null; linkedBy: number }[]> {
    const r = await this.pool.query(
      `SELECT 'discord' AS kind, channel_id AS id, project_id AS project_node_id, linked_by FROM discord_channel_projects
       UNION ALL
       SELECT 'chat' AS kind, id, project_node_id, linked_by FROM chat_channel_projects
       ORDER BY kind, id`,
    );
    return r.rows.map((row) => ({
      kind: row.kind as "discord" | "chat",
      id: row.id as string,
      projectNodeId: row.project_node_id as string | null,
      linkedBy: Number(row.linked_by),
    }));
  }

  // ---- Discussion-to-issue links ----

  async linkDiscussionIssue(discussionId: string, issueId: string, linkedBy: number) {
    // A conflicting row (either the discussion or the issue) is skipped; the read below decides.
    await this.pool.query(
      "INSERT INTO discussion_issue_links (discussion_node_id, issue_node_id, linked_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [discussionId, issueId, linkedBy],
    );
    const r = await this.pool.query("SELECT issue_node_id FROM discussion_issue_links WHERE discussion_node_id = $1", [discussionId]);
    if (r.rows[0]?.issue_node_id !== issueId) {
      throw new Error("discussion or issue is already linked to a different item");
    }
  }
  async issueForDiscussion(discussionId: string): Promise<{ issueId: string; linkedBy: number } | null> {
    const r = await this.pool.query("SELECT issue_node_id, linked_by FROM discussion_issue_links WHERE discussion_node_id = $1", [discussionId]);
    const row = r.rows[0];
    return row ? { issueId: row.issue_node_id as string, linkedBy: Number(row.linked_by) } : null;
  }
  async discussionForIssue(issueId: string): Promise<{ discussionId: string } | null> {
    const r = await this.pool.query("SELECT discussion_node_id FROM discussion_issue_links WHERE issue_node_id = $1", [issueId]);
    return r.rows[0] ? { discussionId: r.rows[0].discussion_node_id as string } : null;
  }

  // ---- Chat channels (URLs arrive sealed; the store never opens them) ----

  async setChatChannel(c: ChatChannel) {
    await this.pool.query(
      `INSERT INTO chat_channel_projects (id, platform, project_node_id, owner_login, installation_id, webhook_url_sealed, linked_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET platform = $2, project_node_id = $3, owner_login = $4, installation_id = $5,
         webhook_url_sealed = $6, linked_by = $7`,
      [c.id, c.platform, c.projectNodeId, c.owner, c.installationId, c.webhookUrlSealed, c.linkedBy, new Date(c.createdAt)],
    );
  }
  async deleteChatChannel(id: string) {
    await this.pool.query("DELETE FROM chat_channel_projects WHERE id = $1", [id]);
  }
  async getChatChannel(id: string): Promise<ChatChannel | null> {
    const r = await this.pool.query("SELECT * FROM chat_channel_projects WHERE id = $1", [id]);
    return r.rows[0] ? rowToChatChannel(r.rows[0]) : null;
  }
  async chatChannelsForProject(projectNodeId: string): Promise<ChatChannel[]> {
    const r = await this.pool.query("SELECT * FROM chat_channel_projects WHERE project_node_id = $1 ORDER BY created_at, id", [projectNodeId]);
    return r.rows.map(rowToChatChannel);
  }

  // ---- Automation rules and run log ----

  async saveRule(r: AutomationRule) {
    await this.pool.query(
      `INSERT INTO automation_rules (id, owner_login, project_node_id, name, enabled, definition, created_by, disabled_reason, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET owner_login = $2, project_node_id = $3, name = $4, enabled = $5, definition = $6,
         created_by = $7, disabled_reason = $8, updated_at = $10`,
      [
        r.id,
        r.owner,
        r.projectNodeId,
        r.name,
        r.enabled,
        JSON.stringify(r.definition),
        r.createdBy,
        r.disabledReason,
        new Date(r.createdAt),
        new Date(r.updatedAt),
      ],
    );
  }
  async getRule(id: string): Promise<AutomationRule | null> {
    const r = await this.pool.query("SELECT * FROM automation_rules WHERE id = $1", [id]);
    return r.rows[0] ? rowToRule(r.rows[0]) : null;
  }
  async rulesForProject(projectNodeId: string): Promise<AutomationRule[]> {
    const r = await this.pool.query("SELECT * FROM automation_rules WHERE project_node_id = $1 ORDER BY created_at, id", [projectNodeId]);
    return r.rows.map(rowToRule);
  }
  async rulesForOwner(owner: string): Promise<AutomationRule[]> {
    const r = await this.pool.query("SELECT * FROM automation_rules WHERE owner_login = $1 ORDER BY created_at, id", [owner]);
    return r.rows.map(rowToRule);
  }
  async rulesForCreator(githubId: number): Promise<AutomationRule[]> {
    const r = await this.pool.query("SELECT * FROM automation_rules WHERE created_by = $1 ORDER BY created_at, id", [githubId]);
    return r.rows.map(rowToRule);
  }
  async deleteRule(id: string) {
    await this.pool.query("DELETE FROM automation_rules WHERE id = $1", [id]);
  }
  async recordRun(r: { ruleId: string; deliveryId: string; nodeId: string; status: AutomationRun["status"]; error: string | null; now: number }) {
    await this.pool.query(
      "INSERT INTO automation_runs (rule_id, delivery_id, node_id, status, error, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [r.ruleId, r.deliveryId, r.nodeId, r.status, r.error, new Date(r.now)],
    );
  }
  async countRunsSince(ruleId: string, sinceMs: number): Promise<number> {
    const r = await this.pool.query("SELECT count(*)::int AS n FROM automation_runs WHERE rule_id = $1 AND created_at >= $2", [ruleId, new Date(sinceMs)]);
    return Number(r.rows[0].n);
  }
  async hasRecentRunForNode(ruleId: string, nodeId: string, sinceMs: number): Promise<boolean> {
    const r = await this.pool.query(
      "SELECT 1 FROM automation_runs WHERE rule_id = $1 AND node_id = $2 AND created_at >= $3 AND status <> 'failed' LIMIT 1",
      [ruleId, nodeId, new Date(sinceMs)],
    );
    return (r.rowCount ?? 0) > 0;
  }
  async listRuns(ruleId: string, limit: number): Promise<AutomationRun[]> {
    const r = await this.pool.query("SELECT * FROM automation_runs WHERE rule_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2", [ruleId, limit]);
    return r.rows.map((row) => ({
      id: Number(row.id),
      ruleId: row.rule_id,
      deliveryId: row.delivery_id,
      nodeId: row.node_id,
      status: row.status,
      error: row.error,
      createdAt: toMs(row.created_at),
    }));
  }

  // ---- Installations ----

  async upsertInstallation(i: { installationId: number; accountLogin: string; status: "active" | "suspended" | "deleted"; now: number }) {
    await this.pool.query(
      `INSERT INTO installations (installation_id, account_login, status, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (installation_id) DO UPDATE SET account_login = $2, status = $3, updated_at = $4`,
      [i.installationId, i.accountLogin, i.status, new Date(i.now)],
    );
  }
  async installationStatus(installationId: number): Promise<string | null> {
    const r = await this.pool.query("SELECT status FROM installations WHERE installation_id = $1", [installationId]);
    return r.rows[0] ? (r.rows[0].status as string) : null;
  }
  async clearInstallation(installationId: number) {
    await this.inTransaction(async (client) => {
      await client.query("UPDATE discord_channel_projects SET installation_id = NULL WHERE installation_id = $1", [installationId]);
      await client.query("UPDATE chat_channel_projects SET installation_id = NULL WHERE installation_id = $1", [installationId]);
    });
  }

  // ---- Sync metadata ----

  async setWatermark(scope: string, cursor: string | null, reconciledAt: number) {
    await this.pool.query(
      `INSERT INTO sync_watermarks (scope, cursor, last_reconciled_at) VALUES ($1, $2, $3)
       ON CONFLICT (scope) DO UPDATE SET cursor = $2, last_reconciled_at = $3`,
      [scope, cursor, new Date(reconciledAt)],
    );
  }
  async getWatermark(scope: string): Promise<{ cursor: string | null; reconciledAt: number } | null> {
    const r = await this.pool.query("SELECT cursor, last_reconciled_at FROM sync_watermarks WHERE scope = $1", [scope]);
    const row = r.rows[0];
    return row ? { cursor: row.cursor as string | null, reconciledAt: row.last_reconciled_at ? toMs(row.last_reconciled_at) : 0 } : null;
  }

  // ---- Pruning (DESIGN.md 6.3). Order matters: finished jobs go before the deliveries they reference. ----

  async prune(o: { now: number; deliveryDays: number; doneJobDays: number; deadJobDays: number; runDays: number; trackerPendingDays?: number }): Promise<Record<string, number>> {
    return this.inTransaction(async (client) => {
      const count = async (sql: string, params: unknown[]) => Number((await client.query(sql, params)).rowCount ?? 0);
      const doneJobs = await count("DELETE FROM outbox_jobs WHERE status = 'done' AND updated_at < $1", [new Date(o.now - o.doneJobDays * DAY_MS)]);
      const deadJobs = await count("DELETE FROM outbox_jobs WHERE status = 'dead' AND updated_at < $1", [new Date(o.now - o.deadJobDays * DAY_MS)]);
      const deliveries = await count(
        `DELETE FROM webhook_deliveries d
         WHERE d.received_at < $1
           AND NOT EXISTS (SELECT 1 FROM outbox_jobs j WHERE j.delivery_id = d.delivery_id AND j.status IN ('pending', 'running', 'dead'))`,
        [new Date(o.now - o.deliveryDays * DAY_MS)],
      );
      const sessions = await count("DELETE FROM sessions WHERE expires_at <= $1", [new Date(o.now)]);
      // Chat link codes (D18) are counted with the Discord ones: both are one-time link codes.
      const linkCodes =
        (await count("DELETE FROM discord_link_codes WHERE expires_at <= $1", [new Date(o.now)])) +
        (await count("DELETE FROM chat_link_codes WHERE expires_at <= $1", [new Date(o.now)]));
      const runs = await count("DELETE FROM automation_runs WHERE created_at < $1", [new Date(o.now - o.runDays * DAY_MS)]);
      const trackerPending = await count("DELETE FROM tracker_pending WHERE created_at < $1", [
        new Date(o.now - (o.trackerPendingDays ?? TRACKER_PENDING_DAYS) * DAY_MS),
      ]);
      const trackerLinkCodes = await count("DELETE FROM tracker_link_codes WHERE expires_at <= $1", [new Date(o.now)]);
      return { doneJobs, deadJobs, deliveries, sessions, linkCodes, runs, trackerPending, trackerLinkCodes };
    });
  }

  // ---- Tracker links, pending creations, accounts and link codes (ADR 0012). Ids and keys only. ----

  async createTrackerLink(l: TrackerLink): Promise<boolean> {
    // No conflict target: a clash on the id or on (provider, external_id) both mean the first link wins.
    const r = await this.pool.query(
      `INSERT INTO tracker_links (id, provider, external_id, external_key, external_url, github_kind, owner_login, repository,
         content_node_id, item_node_id, project_node_id, sync_status, created_by, created_at, last_category, allow_public, route_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT DO NOTHING`,
      [
        l.id,
        l.provider,
        l.externalId,
        l.externalKey,
        l.externalUrl,
        l.githubKind,
        l.owner,
        l.repository,
        l.contentNodeId,
        l.itemNodeId,
        l.projectNodeId,
        l.syncStatus,
        l.createdBy,
        new Date(l.createdAt),
        l.lastCategory ?? null,
        l.allowPublic ?? false,
        l.routeKey ?? null,
      ],
    );
    return r.rowCount === 1;
  }
  async getTrackerLink(id: string): Promise<TrackerLink | null> {
    const r = await this.pool.query("SELECT * FROM tracker_links WHERE id = $1", [id]);
    return r.rows[0] ? rowToTrackerLink(r.rows[0]) : null;
  }
  async getTrackerLinkForExternal(provider: TrackerProvider, externalId: string): Promise<TrackerLink | null> {
    const r = await this.pool.query("SELECT * FROM tracker_links WHERE provider = $1 AND external_id = $2", [provider, externalId]);
    return r.rows[0] ? rowToTrackerLink(r.rows[0]) : null;
  }
  async trackerLinksForNodes(nodeIds: string[]): Promise<TrackerLink[]> {
    const ids = nodeIds.filter((id) => typeof id === "string" && id.length > 0);
    if (ids.length === 0) return [];
    const r = await this.pool.query(
      `SELECT * FROM tracker_links
       WHERE item_node_id = ANY($1::text[]) OR content_node_id = ANY($1::text[])
       ORDER BY created_at, id`,
      [ids],
    );
    return r.rows.map(rowToTrackerLink);
  }
  async trackerLinksForProject(projectNodeId: string): Promise<TrackerLink[]> {
    const r = await this.pool.query("SELECT * FROM tracker_links WHERE project_node_id = $1 ORDER BY created_at, id", [projectNodeId]);
    return r.rows.map(rowToTrackerLink);
  }
  async deleteTrackerLink(id: string): Promise<void> {
    await this.pool.query("DELETE FROM tracker_links WHERE id = $1", [id]);
  }
  /** Deletes the link only while it is still an unfilled reservation made at createdAt (ADR 0012). */
  async releaseTrackerReservation(id: string, createdAt: number): Promise<boolean> {
    const r = await this.pool.query(
      `DELETE FROM tracker_links WHERE id = $1 AND created_at = $2 AND content_node_id IS NULL AND item_node_id IS NULL
         AND project_node_id IS NULL RETURNING id`,
      [id, new Date(createdAt)],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async addTrackerPending(p: { provider: TrackerProvider; externalId: string; accountId: string; now: number }): Promise<void> {
    await this.pool.query(
      `INSERT INTO tracker_pending (provider, external_id, account_id, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider, external_id) DO UPDATE SET account_id = $3, created_at = $4`,
      [p.provider, p.externalId, p.accountId, new Date(p.now)],
    );
  }
  async listTrackerPending(provider: TrackerProvider, accountId: string): Promise<string[]> {
    const r = await this.pool.query("SELECT external_id, created_at FROM tracker_pending WHERE provider = $1 AND account_id = $2", [provider, accountId]);
    return r.rows
      .sort((a, b) => toMs(a.created_at) - toMs(b.created_at) || compareText(a.external_id, b.external_id))
      .map((row) => row.external_id as string);
  }
  async removeTrackerPending(provider: TrackerProvider, externalId: string): Promise<void> {
    await this.pool.query("DELETE FROM tracker_pending WHERE provider = $1 AND external_id = $2", [provider, externalId]);
  }
  async trackerPendingExists(provider: TrackerProvider, externalId: string): Promise<boolean> {
    const r = await this.pool.query("SELECT 1 FROM tracker_pending WHERE provider = $1 AND external_id = $2 LIMIT 1", [provider, externalId]);
    return (r.rowCount ?? 0) > 0;
  }

  async setTrackerAccount(a: TrackerAccount): Promise<boolean> {
    // A new row, or the same user's row again (linked_at stays), returns a row. Another user's row is left alone
    // by the WHERE, so nothing returns and the link is refused (rule c).
    const r = await this.pool.query(
      `INSERT INTO tracker_accounts (provider, external_account_id, github_id, linked_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider, external_account_id) DO UPDATE SET linked_at = tracker_accounts.linked_at
       WHERE tracker_accounts.github_id = EXCLUDED.github_id RETURNING github_id`,
      [a.provider, a.externalAccountId, a.githubId, new Date(a.linkedAt)],
    );
    return (r.rowCount ?? 0) > 0;
  }
  async getTrackerAccount(provider: TrackerProvider, externalAccountId: string): Promise<TrackerAccount | null> {
    const r = await this.pool.query("SELECT * FROM tracker_accounts WHERE provider = $1 AND external_account_id = $2", [provider, externalAccountId]);
    return r.rows[0] ? rowToTrackerAccount(r.rows[0]) : null;
  }
  async trackerAccountsForGithubId(githubId: number): Promise<TrackerAccount[]> {
    const r = await this.pool.query("SELECT * FROM tracker_accounts WHERE github_id = $1 ORDER BY provider, linked_at, external_account_id", [githubId]);
    return r.rows.map(rowToTrackerAccount);
  }
  async deleteTrackerAccountsFor(githubId: number, provider: TrackerProvider): Promise<number> {
    const r = await this.pool.query("DELETE FROM tracker_accounts WHERE github_id = $1 AND provider = $2", [githubId, provider]);
    return Number(r.rowCount ?? 0);
  }

  async createTrackerLinkCode(info: TrackerLinkCodeInfo, ttlMs: number): Promise<string> {
    const code = randomId(16);
    await this.pool.query(
      `INSERT INTO tracker_link_codes (code, provider, external_account_id, display_name, expires_at)
       VALUES ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval)`,
      [hashSecret(code), info.provider, info.externalAccountId, info.displayName, String(ttlMs)],
    );
    return code;
  }
  async peekTrackerLinkCode(code: string): Promise<TrackerLinkCodeInfo | null> {
    const r = await this.pool.query(
      "SELECT provider, external_account_id, display_name FROM tracker_link_codes WHERE code = $1 AND expires_at > now()",
      [hashSecret(code)],
    );
    return r.rows[0] ? rowToTrackerLinkCodeInfo(r.rows[0]) : null;
  }
  async consumeTrackerLinkCode(code: string): Promise<TrackerLinkCodeInfo | null> {
    // Delete and check in one statement: a dead code is removed too, and a second call finds nothing.
    const r = await this.pool.query(
      "DELETE FROM tracker_link_codes WHERE code = $1 RETURNING provider, external_account_id, display_name, expires_at > now() AS valid",
      [hashSecret(code)],
    );
    const row = r.rows[0];
    return row?.valid ? rowToTrackerLinkCodeInfo(row) : null;
  }

  async setTrackerLinkCategory(id: string, category: TrackerCategory): Promise<void> {
    await this.pool.query("UPDATE tracker_links SET last_category = $2 WHERE id = $1", [id, category]);
  }
  async setTrackerLinkTargets(id: string, t: { contentNodeId: string | null; itemNodeId: string | null; projectNodeId: string | null }): Promise<void> {
    await this.pool.query("UPDATE tracker_links SET content_node_id = $2, item_node_id = $3, project_node_id = $4 WHERE id = $1", [
      id,
      t.contentNodeId,
      t.itemNodeId,
      t.projectNodeId,
    ]);
  }
  async claimTrackerLinkCategory(id: string, from: TrackerCategory | null, to: TrackerCategory | null): Promise<boolean> {
    // Compare-and-set: one statement, so two outbound jobs cannot both claim the same change.
    const r = await this.pool.query("UPDATE tracker_links SET last_category = $3::text WHERE id = $1 AND last_category IS NOT DISTINCT FROM $2::text", [
      id,
      from,
      to,
    ]);
    return r.rowCount === 1;
  }

  // ---- Owner notices (DESIGN.md 2.4, 3.9). Ids and kinds only. ----

  async addOwnerNotice(n: { githubId: number; kind: OwnerNotice["kind"]; subjectId: string; projectNodeId: string | null; now: number }): Promise<void> {
    await this.pool.query("INSERT INTO owner_notices (github_id, kind, subject_id, project_node_id, created_at) VALUES ($1, $2, $3, $4, $5)", [
      n.githubId,
      n.kind,
      n.subjectId,
      n.projectNodeId,
      new Date(n.now),
    ]);
  }
  async ownerNoticesFor(githubId: number): Promise<OwnerNotice[]> {
    const r = await this.pool.query(
      "SELECT id, kind, subject_id, project_node_id, created_at FROM owner_notices WHERE github_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
      [githubId, OWNER_NOTICE_LIMIT],
    );
    return r.rows.map(rowToOwnerNotice);
  }
  async dismissOwnerNotices(githubId: number, ids?: number[]): Promise<OwnerNotice[]> {
    if (ids !== undefined && ids.length === 0) return [];
    const columns = "RETURNING id, kind, subject_id, project_node_id, created_at";
    const r =
      ids === undefined
        ? await this.pool.query(`DELETE FROM owner_notices WHERE github_id = $1 ${columns}`, [githubId])
        : await this.pool.query(`DELETE FROM owner_notices WHERE github_id = $1 AND id = ANY($2::bigint[]) ${columns}`, [githubId, ids]);
    return r.rows.map(rowToOwnerNotice).sort(newestFirst);
  }

  // ---- Calendar feeds (the calendar contract). The token never reaches the store: only its hash, in token_hash. ----

  async createCalendarFeed(githubId: number, tokenHash: string, label: string, sources: CalendarFeedSources, options: { maxActive?: number } = {}): Promise<CalendarFeedInfo> {
    const insert = `INSERT INTO calendar_feeds (id, github_id, token_hash, label, repos, boards)
       VALUES ($1, $2, $3, $4, $5::text[], $6::text[])
       RETURNING ${CALENDAR_FEED_COLUMNS}`;
    const values = [randomId(), githubId, tokenHash, label, sources.repos, sources.boards];
    if (options.maxActive === undefined) return rowToCalendarFeed((await this.pool.query(insert, values)).rows[0]);

    // The person's user row is locked for the count and the insert, so creates for one person run one at a time and
    // the limit holds under concurrency. The row exists: calendar_feeds.github_id references it.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM github_users WHERE github_id = $1 FOR UPDATE", [githubId]);
      const count = await client.query("SELECT count(*)::int AS n FROM calendar_feeds WHERE github_id = $1 AND revoked_at IS NULL", [githubId]);
      if ((count.rows[0]?.n ?? 0) >= options.maxActive) {
        await client.query("ROLLBACK");
        throw new CalendarFeedLimitError(options.maxActive);
      }
      const r = await client.query(insert, values);
      await client.query("COMMIT");
      return rowToCalendarFeed(r.rows[0]);
    } catch (err) {
      if (!(err instanceof CalendarFeedLimitError)) await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  async listCalendarFeeds(githubId: number): Promise<CalendarFeedInfo[]> {
    const r = await this.pool.query(
      `SELECT ${CALENDAR_FEED_COLUMNS} FROM calendar_feeds
       WHERE github_id = $1 AND revoked_at IS NULL
       ORDER BY created_at DESC, id DESC`,
      [githubId],
    );
    return r.rows.map(rowToCalendarFeed);
  }
  async calendarFeedForToken(tokenHash: string): Promise<CalendarFeedInfo | null> {
    const r = await this.pool.query(`SELECT ${CALENDAR_FEED_COLUMNS} FROM calendar_feeds WHERE token_hash = $1 AND revoked_at IS NULL`, [tokenHash]);
    return r.rows[0] ? rowToCalendarFeed(r.rows[0]) : null;
  }
  async updateCalendarFeed(githubId: number, id: string, change: { label: string; sources: CalendarFeedSources }): Promise<CalendarFeedInfo | null> {
    const r = await this.pool.query(
      `UPDATE calendar_feeds SET label = $3, repos = $4::text[], boards = $5::text[], updated_at = now()
       WHERE id = $1 AND github_id = $2 AND revoked_at IS NULL
       RETURNING ${CALENDAR_FEED_COLUMNS}`,
      [id, githubId, change.label, change.sources.repos, change.sources.boards],
    );
    return r.rows[0] ? rowToCalendarFeed(r.rows[0]) : null;
  }
  async revokeCalendarFeed(githubId: number, id: string): Promise<boolean> {
    const r = await this.pool.query("UPDATE calendar_feeds SET revoked_at = now() WHERE id = $1 AND github_id = $2 AND revoked_at IS NULL RETURNING id", [
      id,
      githubId,
    ]);
    return (r.rowCount ?? 0) > 0;
  }

  async close() {
    await this.pool.end();
  }

  /** Runs fn in one transaction on a single pooled client. Rolls back and rethrows on error. */
  private async inTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

function toMs(value: unknown): number {
  return value instanceof Date ? value.getTime() : new Date(value as string).getTime();
}

/** Newest first, the higher id first on a tie: the order owner notices are listed and dismissed in. */
function newestFirst(a: OwnerNotice, b: OwnerNotice): number {
  return b.createdAt - a.createdAt || b.id - a.id;
}

/** Code-unit order: a deterministic tie-break for rows that share a timestamp. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rowToTrackerLink(row: Record<string, any>): TrackerLink {
  return {
    id: row.id,
    provider: row.provider,
    externalId: row.external_id,
    externalKey: row.external_key,
    externalUrl: row.external_url,
    githubKind: row.github_kind,
    owner: row.owner_login,
    repository: row.repository ?? null,
    contentNodeId: row.content_node_id ?? null,
    itemNodeId: row.item_node_id ?? null,
    projectNodeId: row.project_node_id ?? null,
    syncStatus: row.sync_status === true,
    createdBy: Number(row.created_by),
    createdAt: toMs(row.created_at),
    lastCategory: row.last_category ?? null,
    allowPublic: row.allow_public === true,
    routeKey: row.route_key ?? null,
  };
}

function rowToTrackerAccount(row: Record<string, any>): TrackerAccount {
  return { provider: row.provider, externalAccountId: row.external_account_id, githubId: Number(row.github_id), linkedAt: toMs(row.linked_at) };
}

function rowToTrackerLinkCodeInfo(row: Record<string, any>): TrackerLinkCodeInfo {
  return { provider: row.provider, externalAccountId: row.external_account_id, displayName: row.display_name };
}

function rowToOwnerNotice(row: Record<string, any>): OwnerNotice {
  return { id: Number(row.id), kind: row.kind, subjectId: row.subject_id, projectNodeId: row.project_node_id ?? null, createdAt: toMs(row.created_at) };
}

function rowToCalendarFeed(row: Record<string, any>): CalendarFeedInfo {
  return {
    id: row.id,
    githubId: Number(row.github_id),
    label: row.label,
    sources: { repos: [...(row.repos as string[])], boards: [...(row.boards as string[])] },
    createdAt: new Date(toMs(row.created_at)).toISOString(),
    updatedAt: new Date(toMs(row.updated_at)).toISOString(),
  };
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

function rowToChannelRepo(row: Record<string, any>): ChannelRepo {
  return {
    channelId: row.channel_id,
    repositoryFullName: row.repository_full_name,
    repositoryNodeId: row.repository_node_id,
    defaultCategoryId: row.default_category_id,
    linkedBy: Number(row.linked_by),
  };
}

function rowToSchedule(row: Record<string, any>): DiscordSchedule {
  return {
    id: row.id,
    channelId: row.channel_id,
    kind: row.kind,
    localTime: row.local_time,
    timezone: row.timezone,
    createdBy: Number(row.created_by),
    enabled: row.enabled,
    nextRunAt: toMs(row.next_run_at),
    lastRunAt: row.last_run_at ? toMs(row.last_run_at) : null,
    disabledReason: row.disabled_reason ?? null,
  };
}

function rowToChatChannel(row: Record<string, any>): ChatChannel {
  return {
    id: row.id,
    platform: row.platform,
    projectNodeId: row.project_node_id,
    owner: row.owner_login,
    installationId: row.installation_id === null ? null : Number(row.installation_id),
    webhookUrlSealed: row.webhook_url_sealed,
    linkedBy: Number(row.linked_by),
    createdAt: toMs(row.created_at),
  };
}

function rowToRule(row: Record<string, any>): AutomationRule {
  return {
    id: row.id,
    owner: row.owner_login,
    projectNodeId: row.project_node_id,
    name: row.name,
    enabled: row.enabled,
    definition: row.definition,
    createdBy: Number(row.created_by),
    disabledReason: row.disabled_reason ?? null,
    createdAt: toMs(row.created_at),
    updatedAt: toMs(row.updated_at),
  };
}

function rowToTeamsEndpoint(row: Record<string, unknown>): TeamsEndpoint {
  return {
    id: row.id as string,
    label: row.label as string,
    secretSealed: (row.secret_sealed as string | null) ?? null,
    createdBy: Number(row.created_by),
    createdAt: new Date(row.created_at as string).getTime(),
  };
}

function rowToPushDevice(row: { id: string; github_id: string | number; label: string; created_at: Date; last_sent_at: Date | null }): PushDevice {
  return {
    id: row.id,
    githubId: Number(row.github_id),
    label: row.label,
    createdAt: row.created_at.getTime(),
    lastSentAt: row.last_sent_at ? row.last_sent_at.getTime() : null,
  };
}
