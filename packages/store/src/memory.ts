import { chatLinkCode, hashSecret, normalizeChatLinkCode, randomId } from "./crypto";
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
/** last_error is capped here as a backstop. The caller is still responsible for sanitising the text. */
const MAX_ERROR_CHARS = 500;

type JobStatus = "pending" | "running" | "done" | "dead";

interface JobRow {
  id: string;
  deliveryId: string;
  sink: string;
  event: OutboxEvent;
  status: JobStatus;
  attempts: number;
  nextAttemptAt: number;
  lockedUntil: number | null;
  lastError: string | null;
  updatedAt: number;
}

interface MappingFlags {
  titlesDisabled: boolean;
  failureCount: number;
  ownerNoticePending: boolean;
}

const DEFAULT_FLAGS: MappingFlags = { titlesDisabled: false, failureCount: 0, ownerNoticePending: false };

/**
 * In-process store for development and tests. Forgets everything on restart.
 * Semantics follow DESIGN.md 6.2 and the SQL in packages/store/migrations; contract.ts checks both stores.
 */
export class MemoryStore implements Store {
  private deliveries = new Map<string, { receivedAt: number; eventName: string | null }>();
  private jobs: JobRow[] = [];
  private jobSeq = 1;
  private users = new Map<number, UserRecord>();
  /** Keys are SHA-256 of the raw session id (DESIGN.md 2.10). */
  private sessions = new Map<string, { githubId: number; expires: number }>();
  /** Keys are SHA-256 of the raw link code. */
  private linkCodes = new Map<string, { discordUserId: string; expires: number }>();
  private chatLinkCodes = new Map<string, { githubId: number; expires: number }>();
  private chatIdentities = new Map<string, { platform: ChatPlatform; externalUserId: string; githubId: number; linkedAt: number }>();
  private chatInbound = new Map<string, ChatInboundChannel>();
  private teamsEndpoints = new Map<string, TeamsEndpoint>();
  private discordLinks = new Map<string, number>();
  private channels = new Map<string, ChannelMapping>();
  private channelFlags = new Map<string, MappingFlags>();
  private channelRepos = new Map<string, ChannelRepo & { createdAt: number }>();
  private schedules = new Map<string, DiscordSchedule>();
  private discussionLinks = new Map<string, { issueId: string; linkedBy: number }>();
  private chatChannels = new Map<string, ChatChannel>();
  private chatFlags = new Map<string, MappingFlags>();
  private rules = new Map<string, AutomationRule>();
  private runs: AutomationRun[] = [];
  private runSeq = 1;
  private installations = new Map<number, { accountLogin: string; status: "active" | "suspended" | "deleted" }>();
  private watermarks = new Map<string, { cursor: string | null; reconciledAt: number }>();
  /** Keyed by link id. createTrackerLink also refuses a second link for the same (provider, external id). */
  private trackerLinks = new Map<string, TrackerLink>();
  /** Keyed by pairKey(provider, external id), as the table's primary key is. */
  private trackerPending = new Map<string, { provider: TrackerProvider; externalId: string; accountId: string; createdAt: number }>();
  /** Keyed by pairKey(provider, external account id). */
  private trackerAccounts = new Map<string, TrackerAccount>();
  /** Keys are SHA-256 of the raw link code, as for Discord link codes. */
  private trackerLinkCodes = new Map<string, { info: TrackerLinkCodeInfo; expires: number }>();
  /** Owner notices in insert order. Filtered by person on read. Ids come from ownerNoticeSeq, as the table's do. */
  private ownerNotices: (OwnerNotice & { githubId: number })[] = [];
  private ownerNoticeSeq = 1;
  /**
   * Calendar feeds by feed id. Only the token's hash is kept, as the token_hash column keeps it. A revoked feed keeps its
   * entry with revokedAt set, as its row keeps revoked_at.
   */
  private calendarFeeds = new Map<string, { info: CalendarFeedInfo; tokenHash: string; revokedAt: string | null }>();

  private columnLimitRows = new Map<string, ColumnLimit>();
  private trackerCommentClaims = new Set<string>();
  private pushDeviceRows = new Map<string, PushTarget & { endpointHash: string }>();
  private pushPrefs = new Map<number, PushPreferences>();

  constructor(private readonly now: () => number = Date.now) {}

  async addPushDevice(input: { githubId: number; endpoint: string; keys: { p256dh: string; auth: string }; label: string }): Promise<PushDevice> {
    this.requireKnownUser(input.githubId);
    const endpointHash = hashSecret(input.endpoint);
    const existing = [...this.pushDeviceRows.values()].find((d) => d.endpointHash === endpointHash);
    if (existing) this.pushDeviceRows.delete(existing.id);
    const mine = [...this.pushDeviceRows.values()].filter((d) => d.githubId === input.githubId).sort((a, b) => a.createdAt - b.createdAt);
    for (const old of mine.slice(0, Math.max(0, mine.length - (MAX_PUSH_DEVICES - 1)))) this.pushDeviceRows.delete(old.id);
    const row = {
      id: existing?.id ?? randomId(18),
      githubId: input.githubId,
      label: input.label,
      createdAt: existing?.createdAt ?? this.now(),
      lastSentAt: existing?.lastSentAt ?? null,
      endpoint: input.endpoint,
      keys: { ...input.keys },
      endpointHash,
    };
    this.pushDeviceRows.set(row.id, row);
    return pushDeviceView(row);
  }
  async pushDevices(githubId: number): Promise<PushDevice[]> {
    return this.pushRows(githubId).map(pushDeviceView);
  }
  async pushTargets(githubId: number): Promise<PushTarget[]> {
    return this.pushRows(githubId).map((d) => ({ ...pushDeviceView(d), endpoint: d.endpoint, keys: { ...d.keys } }));
  }
  async removePushDevice(githubId: number | null, id: string): Promise<boolean> {
    const d = this.pushDeviceRows.get(id);
    if (!d || (githubId !== null && d.githubId !== githubId)) return false;
    return this.pushDeviceRows.delete(id);
  }
  async markPushSent(id: string, at: number): Promise<void> {
    const d = this.pushDeviceRows.get(id);
    if (d) d.lastSentAt = at;
  }
  async pushPreferences(githubId: number): Promise<PushPreferences> {
    return { ...(this.pushPrefs.get(githubId) ?? { reviewRequested: true, assigned: true, mentioned: true }) };
  }
  async setPushPreferences(githubId: number, preferences: PushPreferences): Promise<void> {
    this.requireKnownUser(githubId);
    this.pushPrefs.set(githubId, { reviewRequested: preferences.reviewRequested, assigned: preferences.assigned, mentioned: preferences.mentioned });
  }
  async pushRecipients(githubIds: number[], category: PushCategory): Promise<number[]> {
    const out: number[] = [];
    for (const id of new Set(githubIds)) {
      if (!this.pushRows(id).length) continue;
      const p = await this.pushPreferences(id);
      if (category === "review_requested" ? p.reviewRequested : category === "assigned" ? p.assigned : p.mentioned) out.push(id);
    }
    return out.sort((a, b) => a - b);
  }
  async githubIdsForLogins(logins: string[]): Promise<number[]> {
    const wanted = new Set(logins.map((l) => l.toLowerCase()));
    return [...this.users.values()].filter((u) => wanted.has(u.login.toLowerCase())).map((u) => u.githubId).sort((a, b) => a - b);
  }
  private pushRows(githubId: number) {
    return [...this.pushDeviceRows.values()].filter((d) => d.githubId === githubId).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async claimTrackerComment(linkId: string, direction: TrackerCommentDirection, sourceId: string): Promise<boolean> {
    // The link must exist, as the foreign key requires in Postgres.
    if (!this.trackerLinks.has(linkId)) throw new Error("tracker link not found");
    const key = JSON.stringify([linkId, direction, sourceId]);
    if (this.trackerCommentClaims.has(key)) return false;
    this.trackerCommentClaims.add(key);
    return true;
  }
  async releaseTrackerComment(linkId: string, direction: TrackerCommentDirection, sourceId: string): Promise<void> {
    this.trackerCommentClaims.delete(JSON.stringify([linkId, direction, sourceId]));
  }

  async columnLimits(projectNodeId: string): Promise<ColumnLimit[]> {
    return [...this.columnLimitRows.values()]
      .filter((l) => l.projectNodeId === projectNodeId)
      .sort((a, b) => a.fieldId.localeCompare(b.fieldId) || a.optionId.localeCompare(b.optionId))
      .map((l) => ({ ...l }));
  }
  async setColumnLimit(input: { projectNodeId: string; fieldId: string; optionId: string; limit: number | null; setBy: number }): Promise<void> {
    const key = JSON.stringify([input.projectNodeId, input.fieldId, input.optionId]);
    if (input.limit === null) {
      this.columnLimitRows.delete(key);
      return;
    }
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 999) throw new RangeError("A column limit is a whole number from 1 to 999");
    this.columnLimitRows.set(key, { projectNodeId: input.projectNodeId, fieldId: input.fieldId, optionId: input.optionId, limit: input.limit, setBy: input.setBy });
  }

  async upsertUser(user: UserRecord) {
    this.users.set(user.githubId, structuredClone(user));
  }
  async getUser(githubId: number) {
    const u = this.users.get(githubId);
    return u ? structuredClone(u) : null;
  }

  async createSession(githubId: number, ttlMs: number) {
    const id = randomId();
    this.sessions.set(hashSecret(id), { githubId, expires: this.now() + ttlMs });
    return id;
  }
  async getSessionUser(id: string) {
    const s = this.sessions.get(hashSecret(id));
    if (!s || s.expires <= this.now()) return null;
    return s.githubId;
  }
  async deleteSession(id: string) {
    this.sessions.delete(hashSecret(id));
  }

  // ---- Slack and Teams linking and command channels (D18) ----

  async createChatLinkCode(githubId: number, ttlMs: number) {
    this.requireKnownUser(githubId);
    const code = chatLinkCode();
    this.chatLinkCodes.set(hashSecret(code), { githubId, expires: this.now() + ttlMs });
    return code;
  }
  async consumeChatLinkCode(code: string) {
    const key = hashSecret(normalizeChatLinkCode(code));
    const c = this.chatLinkCodes.get(key);
    this.chatLinkCodes.delete(key);
    return c && c.expires > this.now() ? c.githubId : null;
  }
  async linkChatIdentity(platform: ChatPlatform, externalUserId: string, githubId: number) {
    this.requireKnownUser(githubId);
    this.chatIdentities.set(`${platform}|${externalUserId}`, { platform, externalUserId, githubId, linkedAt: this.now() });
  }
  async githubIdForChatIdentity(platform: ChatPlatform, externalUserId: string) {
    return this.chatIdentities.get(`${platform}|${externalUserId}`)?.githubId ?? null;
  }
  async unlinkChatIdentity(platform: ChatPlatform, externalUserId: string) {
    const key = `${platform}|${externalUserId}`;
    const link = this.chatIdentities.get(key);
    if (!link) return;
    this.chatIdentities.delete(key);
    for (const [k, c] of this.chatInbound) if (c.platform === platform && c.linkedBy === link.githubId) this.chatInbound.delete(k);
  }
  async chatIdentitiesFor(githubId: number) {
    return [...this.chatIdentities.values()]
      .filter((l) => l.githubId === githubId)
      .map((l) => ({ platform: l.platform, externalUserId: l.externalUserId, linkedAt: l.linkedAt }));
  }
  async setChatInboundChannel(c: ChatInboundChannel) {
    this.requireKnownUser(c.linkedBy);
    this.chatInbound.set(`${c.platform}|${c.workspaceId}|${c.channelId}`, { ...c });
  }
  async getChatInboundChannel(platform: ChatPlatform, workspaceId: string, channelId: string) {
    const c = this.chatInbound.get(`${platform}|${workspaceId}|${channelId}`);
    return c ? { ...c } : null;
  }
  async createTeamsEndpoint(e: { label: string; createdBy: number }) {
    this.requireKnownUser(e.createdBy);
    const endpoint: TeamsEndpoint = { id: randomId(18), label: e.label, secretSealed: null, createdBy: e.createdBy, createdAt: this.now() };
    this.teamsEndpoints.set(endpoint.id, endpoint);
    return { ...endpoint };
  }
  async getTeamsEndpoint(id: string) {
    const e = this.teamsEndpoints.get(id);
    return e ? { ...e } : null;
  }
  async listTeamsEndpoints(createdBy: number) {
    return [...this.teamsEndpoints.values()].filter((e) => e.createdBy === createdBy).map((e) => ({ ...e }));
  }
  async setTeamsEndpointSecret(createdBy: number, id: string, secretSealed: string) {
    const e = this.teamsEndpoints.get(id);
    if (!e || e.createdBy !== createdBy) return false;
    e.secretSealed = secretSealed;
    return true;
  }
  async deleteTeamsEndpoint(createdBy: number, id: string) {
    const e = this.teamsEndpoints.get(id);
    if (!e || e.createdBy !== createdBy) return false;
    return this.teamsEndpoints.delete(id);
  }

  async createLinkCode(discordUserId: string, ttlMs: number) {
    const code = randomId(16);
    this.linkCodes.set(hashSecret(code), { discordUserId, expires: this.now() + ttlMs });
    return code;
  }
  async consumeLinkCode(code: string) {
    const key = hashSecret(code);
    const c = this.linkCodes.get(key);
    this.linkCodes.delete(key);
    return c && c.expires > this.now() ? c.discordUserId : null;
  }
  async peekLinkCode(code: string) {
    const c = this.linkCodes.get(hashSecret(code));
    return c && c.expires > this.now() ? c.discordUserId : null;
  }
  async linkDiscord(discordUserId: string, githubId: number) {
    this.discordLinks.set(discordUserId, githubId);
  }
  async hasDiscordLink(githubId: number): Promise<boolean> {
    return [...this.discordLinks.values()].includes(githubId);
  }
  async githubIdForDiscord(discordUserId: string) {
    return this.discordLinks.get(discordUserId) ?? null;
  }
  async unlinkDiscord(discordUserId: string) {
    const githubId = this.discordLinks.get(discordUserId);
    if (githubId === undefined) return;
    this.discordLinks.delete(discordUserId);
    // The person's channel project mappings go, with their flags, so a removed mapping is never checked again (F8-unlink).
    for (const [channelId, m] of this.channels) {
      if (m.linkedBy !== githubId) continue;
      this.channels.delete(channelId);
      this.channelFlags.delete(channelId);
    }
    for (const [key, r] of this.channelRepos) if (r.linkedBy === githubId) this.channelRepos.delete(key);
    for (const s of this.schedules.values()) {
      if (s.createdBy !== githubId) continue;
      s.enabled = false;
      s.disabledReason = UNLINK_REASON;
    }
  }

  async setChannelProject(m: ChannelMapping) {
    this.channels.set(m.channelId, { ...m });
  }
  async getChannelProject(channelId: string) {
    const m = this.channels.get(channelId);
    return m ? { ...m } : null;
  }
  async channelsForProject(projectId: string) {
    return [...this.channels.values()].filter((c) => c.projectId === projectId).map((c) => ({ ...c }));
  }
  async clearChannelProject(channelId: string) {
    this.channels.delete(channelId);
    this.channelFlags.delete(channelId);
  }

  async setChannelRepo(r: ChannelRepo) {
    const key = repoKey(r.channelId, r.repositoryFullName);
    const existing = this.channelRepos.get(key);
    this.channelRepos.set(key, { ...r, createdAt: existing?.createdAt ?? this.now() });
  }
  async removeChannelRepo(channelId: string, repositoryFullName: string) {
    this.channelRepos.delete(repoKey(channelId, repositoryFullName));
  }
  async reposForChannel(channelId: string): Promise<ChannelRepo[]> {
    return [...this.channelRepos.values()]
      .filter((r) => r.channelId === channelId)
      .sort((a, b) => a.repositoryFullName.localeCompare(b.repositoryFullName))
      .map(stripRepo);
  }
  async channelsForRepo(repositoryNodeId: string): Promise<ChannelRepo[]> {
    return [...this.channelRepos.values()]
      .filter((r) => r.repositoryNodeId === repositoryNodeId)
      .sort((a, b) => a.channelId.localeCompare(b.channelId))
      .map(stripRepo);
  }

  async knownDeliveries(deliveryIds: string[]): Promise<Set<string>> {
    return new Set(deliveryIds.filter((id) => this.deliveries.has(id)));
  }

  async enqueueEvent(input: { deliveryId: string; eventName: string; event: OutboxEvent; sinks: string[]; now: number }): Promise<boolean> {
    // The delivery and its jobs commit together, or not at all: one synchronous block, no await.
    if (this.deliveries.has(input.deliveryId)) return false;
    this.deliveries.set(input.deliveryId, { receivedAt: input.now, eventName: input.eventName });
    for (const sink of new Set(input.sinks)) {
      this.jobs.push({
        id: String(this.jobSeq++),
        deliveryId: input.deliveryId,
        sink,
        event: { ...input.event, deliveryId: input.deliveryId },
        status: "pending",
        attempts: 0,
        nextAttemptAt: input.now,
        lockedUntil: null,
        lastError: null,
        updatedAt: this.now(),
      });
    }
    return true;
  }

  async claimJobs(o: ClaimJobsOptions): Promise<{ id: string; sink: string; attempts: number; event: OutboxEvent }[]> {
    const excluded = new Set(o.excludeSinks ?? []);
    const due = this.jobs
      .filter((j) => (o.sink === undefined || j.sink === o.sink) && !excluded.has(j.sink))
      .filter((j) => (j.status === "pending" && j.nextAttemptAt <= o.now) || (j.status === "running" && (j.lockedUntil ?? 0) <= o.now))
      .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || Number(a.id) - Number(b.id))
      .slice(0, o.limit);
    return due.map((j) => {
      j.status = "running";
      j.attempts += 1;
      j.lockedUntil = o.now + o.leaseMs;
      j.updatedAt = this.now();
      return { id: j.id, sink: j.sink, attempts: j.attempts, event: { ...j.event } };
    });
  }

  async completeJob(id: string) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) return;
    j.status = "done";
    j.lockedUntil = null;
    j.updatedAt = this.now();
  }

  async failJob(id: string, o: { error: string; nextAttemptAt: number; dead: boolean }) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) return;
    j.status = o.dead ? "dead" : "pending";
    if (!o.dead) j.nextAttemptAt = o.nextAttemptAt;
    j.lockedUntil = null;
    j.lastError = o.error.slice(0, MAX_ERROR_CHARS);
    j.updatedAt = this.now();
  }

  async clearInstallation(installationId: number) {
    for (const m of this.channels.values()) if (m.installationId === installationId) m.installationId = null;
    for (const c of this.chatChannels.values()) if (c.installationId === installationId) c.installationId = null;
  }

  async setChannelFlags(f: { kind: "discord" | "chat"; id: string; titlesDisabled: boolean; failureCount: number; ownerNoticePending: boolean }) {
    const exists = f.kind === "discord" ? this.channels.has(f.id) : this.chatChannels.has(f.id);
    if (!exists) return;
    const target = f.kind === "discord" ? this.channelFlags : this.chatFlags;
    target.set(f.id, { titlesDisabled: f.titlesDisabled, failureCount: f.failureCount, ownerNoticePending: f.ownerNoticePending });
  }

  async setChannelFailureCount(kind: "discord" | "chat", id: string, failureCount: number) {
    const exists = kind === "discord" ? this.channels.has(id) : this.chatChannels.has(id);
    if (!exists) return;
    const target = kind === "discord" ? this.channelFlags : this.chatFlags;
    target.set(id, { ...this.flagsFor(target, id), failureCount });
  }

  /** Titles off and an owner notice pending, only while titles are on. False for a missing mapping (as Postgres's UPDATE matches no row). */
  async markChannelTitlesOff(kind: "discord" | "chat", id: string): Promise<boolean> {
    const exists = kind === "discord" ? this.channels.has(id) : this.chatChannels.has(id);
    if (!exists) return false;
    const target = kind === "discord" ? this.channelFlags : this.chatFlags;
    const flags = this.flagsFor(target, id);
    if (flags.titlesDisabled) return false;
    target.set(id, { ...flags, titlesDisabled: true, ownerNoticePending: true });
    return true;
  }

  async setChannelOwnerNoticePending(kind: "discord" | "chat", id: string, pending: boolean): Promise<void> {
    const exists = kind === "discord" ? this.channels.has(id) : this.chatChannels.has(id);
    if (!exists) return;
    const target = kind === "discord" ? this.channelFlags : this.chatFlags;
    target.set(id, { ...this.flagsFor(target, id), ownerNoticePending: pending });
  }

  async getChannelFlags(kind: "discord" | "chat", id: string): Promise<ChannelFlags | null> {
    const exists = kind === "discord" ? this.channels.has(id) : this.chatChannels.has(id);
    if (!exists) return null;
    return { ...this.flagsFor(kind === "discord" ? this.channelFlags : this.chatFlags, id) };
  }

  async listAllMappings(): Promise<{ kind: "discord" | "chat"; id: string; projectNodeId: string | null; linkedBy: number }[]> {
    const discord = [...this.channels.values()].map((m) => ({ kind: "discord" as const, id: m.channelId, projectNodeId: m.projectId, linkedBy: m.linkedBy }));
    const chat = [...this.chatChannels.values()].map((c) => ({ kind: "chat" as const, id: c.id, projectNodeId: c.projectNodeId, linkedBy: c.linkedBy }));
    return [...discord, ...chat].sort((a, b) => (a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind.localeCompare(b.kind)));
  }

  async upsertSchedule(s: DiscordSchedule) {
    this.schedules.set(s.id, { ...s, disabledReason: s.disabledReason ?? null });
  }
  async deleteSchedule(id: string) {
    this.schedules.delete(id);
  }
  async finishScheduleRun(id: string, leaseNextRunAt: number, patch: { nextRunAt: number; lastRunAt?: number; disabledReason?: string }) {
    const s = this.schedules.get(id);
    if (!s || !s.enabled || s.nextRunAt !== leaseNextRunAt) return false;
    s.nextRunAt = patch.nextRunAt;
    if (patch.lastRunAt !== undefined) s.lastRunAt = patch.lastRunAt;
    if (patch.disabledReason !== undefined) {
      s.enabled = false;
      s.disabledReason = patch.disabledReason;
    }
    return true;
  }
  async schedulesForChannel(channelId: string): Promise<DiscordSchedule[]> {
    return [...this.schedules.values()]
      .filter((s) => s.channelId === channelId)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => ({ ...s }));
  }
  async schedulesForCreator(githubId: number): Promise<DiscordSchedule[]> {
    return [...this.schedules.values()]
      .filter((s) => s.createdBy === githubId)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => ({ ...s }));
  }
  async claimDueSchedules(now: number, limit: number): Promise<DiscordSchedule[]> {
    const due = [...this.schedules.values()]
      .filter((s) => s.enabled && s.nextRunAt <= now)
      .sort((a, b) => a.nextRunAt - b.nextRunAt || a.id.localeCompare(b.id))
      .slice(0, limit);
    return due.map((s) => {
      s.nextRunAt = now + SCHEDULE_CLAIM_MS;
      return { ...s };
    });
  }

  async linkDiscussionIssue(discussionId: string, issueId: string, linkedBy: number) {
    const existing = this.discussionLinks.get(discussionId);
    if (existing) {
      if (existing.issueId === issueId) return;
      throw new Error("discussion is already linked to a different issue");
    }
    for (const link of this.discussionLinks.values()) {
      if (link.issueId === issueId) throw new Error("issue is already linked to a different discussion");
    }
    this.discussionLinks.set(discussionId, { issueId, linkedBy });
  }
  async issueForDiscussion(discussionId: string): Promise<{ issueId: string; linkedBy: number } | null> {
    const link = this.discussionLinks.get(discussionId);
    return link ? { ...link } : null;
  }
  async discussionForIssue(issueId: string): Promise<{ discussionId: string } | null> {
    for (const [discussionId, link] of this.discussionLinks) {
      if (link.issueId === issueId) return { discussionId };
    }
    return null;
  }

  async setChatChannel(c: ChatChannel) {
    const existing = this.chatChannels.get(c.id);
    this.chatChannels.set(c.id, { ...c, createdAt: existing?.createdAt ?? c.createdAt });
  }
  async deleteChatChannel(id: string) {
    this.chatChannels.delete(id);
    this.chatFlags.delete(id);
  }
  async getChatChannel(id: string): Promise<ChatChannel | null> {
    const c = this.chatChannels.get(id);
    return c ? { ...c } : null;
  }
  async chatChannelsForProject(projectNodeId: string): Promise<ChatChannel[]> {
    return [...this.chatChannels.values()]
      .filter((c) => c.projectNodeId === projectNodeId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((c) => ({ ...c }));
  }

  async saveRule(r: AutomationRule) {
    const existing = this.rules.get(r.id);
    this.rules.set(r.id, structuredClone({ ...r, createdAt: existing?.createdAt ?? r.createdAt }));
  }
  async getRule(id: string): Promise<AutomationRule | null> {
    const r = this.rules.get(id);
    return r ? structuredClone(r) : null;
  }
  async rulesForProject(projectNodeId: string): Promise<AutomationRule[]> {
    return this.sortedRules((r) => r.projectNodeId === projectNodeId);
  }
  async rulesForOwner(owner: string): Promise<AutomationRule[]> {
    return this.sortedRules((r) => r.owner === owner);
  }
  async rulesForCreator(githubId: number): Promise<AutomationRule[]> {
    return this.sortedRules((r) => r.createdBy === githubId);
  }
  async deleteRule(id: string) {
    this.rules.delete(id);
    this.runs = this.runs.filter((r) => r.ruleId !== id);
  }
  async recordRun(r: { ruleId: string; deliveryId: string; nodeId: string; status: AutomationRun["status"]; error: string | null; now: number }) {
    if (!this.rules.has(r.ruleId)) throw new Error("automation rule does not exist");
    this.runs.push({ id: this.runSeq++, ruleId: r.ruleId, deliveryId: r.deliveryId, nodeId: r.nodeId, status: r.status, error: r.error, createdAt: r.now });
  }
  async countRunsSince(ruleId: string, sinceMs: number): Promise<number> {
    return this.runs.filter((r) => r.ruleId === ruleId && r.createdAt >= sinceMs).length;
  }
  async hasRecentRunForNode(ruleId: string, nodeId: string, sinceMs: number): Promise<boolean> {
    return this.runs.some((r) => r.ruleId === ruleId && r.nodeId === nodeId && r.createdAt >= sinceMs && r.status !== "failed");
  }
  async listRuns(ruleId: string, limit: number): Promise<AutomationRun[]> {
    return this.runs
      .filter((r) => r.ruleId === ruleId)
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async upsertInstallation(i: { installationId: number; accountLogin: string; status: "active" | "suspended" | "deleted"; now: number }) {
    this.installations.set(i.installationId, { accountLogin: i.accountLogin, status: i.status });
  }
  async installationStatus(installationId: number): Promise<string | null> {
    return this.installations.get(installationId)?.status ?? null;
  }

  async setWatermark(scope: string, cursor: string | null, reconciledAt: number) {
    this.watermarks.set(scope, { cursor, reconciledAt });
  }
  async getWatermark(scope: string): Promise<{ cursor: string | null; reconciledAt: number } | null> {
    const w = this.watermarks.get(scope);
    return w ? { ...w } : null;
  }

  async prune(o: { now: number; deliveryDays: number; doneJobDays: number; deadJobDays: number; runDays: number; trackerPendingDays?: number }): Promise<Record<string, number>> {
    const counts = { doneJobs: 0, deadJobs: 0, deliveries: 0, sessions: 0, linkCodes: 0, runs: 0, trackerPending: 0, trackerLinkCodes: 0 };
    // 1 and 2: finished jobs past their retention.
    const doneCut = o.now - o.doneJobDays * DAY_MS;
    const deadCut = o.now - o.deadJobDays * DAY_MS;
    this.jobs = this.jobs.filter((j) => {
      if (j.status === "done" && j.updatedAt < doneCut) {
        counts.doneJobs++;
        return false;
      }
      if (j.status === "dead" && j.updatedAt < deadCut) {
        counts.deadJobs++;
        return false;
      }
      return true;
    });
    // 3: deliveries past retention that no pending or running job, and no dead job still inside its own
    // retention, references. Their remaining finished jobs go with them, as the ON DELETE CASCADE in
    // migration 002 does; keeping the delivery keeps the dead-letter record for its full deadJobDays.
    const live = new Set(
      this.jobs.filter((j) => j.status === "pending" || j.status === "running" || j.status === "dead").map((j) => j.deliveryId),
    );
    const deliveryCut = o.now - o.deliveryDays * DAY_MS;
    const removed = new Set<string>();
    for (const [id, d] of this.deliveries) {
      if (d.receivedAt < deliveryCut && !live.has(id)) {
        this.deliveries.delete(id);
        removed.add(id);
        counts.deliveries++;
      }
    }
    if (removed.size > 0) this.jobs = this.jobs.filter((j) => !removed.has(j.deliveryId));
    // 4: expired sessions and link codes.
    for (const [k, s] of this.sessions) if (s.expires <= o.now && this.sessions.delete(k)) counts.sessions++;
    for (const [k, c] of this.linkCodes) if (c.expires <= o.now && this.linkCodes.delete(k)) counts.linkCodes++;
    // Chat link codes (D18) are counted with the Discord ones: both are one-time link codes.
    for (const [k, c] of this.chatLinkCodes) if (c.expires <= o.now && this.chatLinkCodes.delete(k)) counts.linkCodes++;
    // 5: automation run log.
    const runCut = o.now - o.runDays * DAY_MS;
    const before = this.runs.length;
    this.runs = this.runs.filter((r) => r.createdAt >= runCut);
    counts.runs = before - this.runs.length;
    // 6: tracker pending rows past their window, and expired tracker link codes (ADR 0012).
    const pendingCut = o.now - (o.trackerPendingDays ?? TRACKER_PENDING_DAYS) * DAY_MS;
    for (const [k, p] of this.trackerPending) if (p.createdAt < pendingCut && this.trackerPending.delete(k)) counts.trackerPending++;
    for (const [k, c] of this.trackerLinkCodes) if (c.expires <= o.now && this.trackerLinkCodes.delete(k)) counts.trackerLinkCodes++;
    return counts;
  }

  // ---- Tracker links, pending creations, accounts and link codes (ADR 0012). Ids and keys only. ----

  async createTrackerLink(l: TrackerLink): Promise<boolean> {
    if (this.trackerLinks.has(l.id)) return false;
    for (const existing of this.trackerLinks.values()) {
      if (existing.provider === l.provider && existing.externalId === l.externalId) return false;
    }
    this.requireKnownUser(l.createdBy);
    this.trackerLinks.set(l.id, {
      ...l,
      lastCategory: l.lastCategory ?? null,
      allowPublic: l.allowPublic ?? false,
      routeKey: l.routeKey ?? null,
    });
    return true;
  }
  async getTrackerLink(id: string): Promise<TrackerLink | null> {
    const l = this.trackerLinks.get(id);
    return l ? { ...l } : null;
  }
  async getTrackerLinkForExternal(provider: TrackerProvider, externalId: string): Promise<TrackerLink | null> {
    for (const l of this.trackerLinks.values()) {
      if (l.provider === provider && l.externalId === externalId) return { ...l };
    }
    return null;
  }
  async trackerLinksForNodes(nodeIds: string[]): Promise<TrackerLink[]> {
    const ids = new Set(nodeIds.filter((id) => typeof id === "string" && id.length > 0));
    if (ids.size === 0) return [];
    return this.sortedTrackerLinks((l) => (l.itemNodeId !== null && ids.has(l.itemNodeId)) || (l.contentNodeId !== null && ids.has(l.contentNodeId)));
  }
  async trackerLinksForProject(projectNodeId: string): Promise<TrackerLink[]> {
    return this.sortedTrackerLinks((l) => l.projectNodeId === projectNodeId);
  }
  async deleteTrackerLink(id: string): Promise<void> {
    this.trackerLinks.delete(id);
    for (const key of this.trackerCommentClaims) if ((JSON.parse(key) as string[])[0] === id) this.trackerCommentClaims.delete(key);
  }
  /** Only an unfilled reservation made at this exact time goes: none of its three node ids is set yet (ADR 0012). */
  async releaseTrackerReservation(id: string, createdAt: number): Promise<boolean> {
    const l = this.trackerLinks.get(id);
    if (!l || l.createdAt !== createdAt || l.contentNodeId !== null || l.itemNodeId !== null || l.projectNodeId !== null) return false;
    this.trackerLinks.delete(id);
    return true;
  }

  async addTrackerPending(p: { provider: TrackerProvider; externalId: string; accountId: string; now: number }): Promise<void> {
    this.trackerPending.set(pairKey(p.provider, p.externalId), { provider: p.provider, externalId: p.externalId, accountId: p.accountId, createdAt: p.now });
  }
  async listTrackerPending(provider: TrackerProvider, accountId: string): Promise<string[]> {
    return [...this.trackerPending.values()]
      .filter((row) => row.provider === provider && row.accountId === accountId)
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.externalId, b.externalId))
      .map((row) => row.externalId);
  }
  async removeTrackerPending(provider: TrackerProvider, externalId: string): Promise<void> {
    this.trackerPending.delete(pairKey(provider, externalId));
  }
  async trackerPendingExists(provider: TrackerProvider, externalId: string): Promise<boolean> {
    return this.trackerPending.has(pairKey(provider, externalId));
  }

  async setTrackerAccount(a: TrackerAccount): Promise<boolean> {
    // Conditional, never a re-point (rule c): the first link stands. The same user again changes nothing.
    const key = pairKey(a.provider, a.externalAccountId);
    const existing = this.trackerAccounts.get(key);
    if (existing) return existing.githubId === a.githubId;
    this.requireKnownUser(a.githubId);
    this.trackerAccounts.set(key, { ...a });
    return true;
  }
  async getTrackerAccount(provider: TrackerProvider, externalAccountId: string): Promise<TrackerAccount | null> {
    const a = this.trackerAccounts.get(pairKey(provider, externalAccountId));
    return a ? { ...a } : null;
  }
  async trackerAccountsForGithubId(githubId: number): Promise<TrackerAccount[]> {
    return [...this.trackerAccounts.values()]
      .filter((a) => a.githubId === githubId)
      .sort((a, b) => compareText(a.provider, b.provider) || a.linkedAt - b.linkedAt || compareText(a.externalAccountId, b.externalAccountId))
      .map((a) => ({ ...a }));
  }
  async deleteTrackerAccountsFor(githubId: number, provider: TrackerProvider): Promise<number> {
    let removed = 0;
    for (const [key, a] of this.trackerAccounts) {
      if (a.githubId === githubId && a.provider === provider && this.trackerAccounts.delete(key)) removed++;
    }
    return removed;
  }

  async createTrackerLinkCode(info: TrackerLinkCodeInfo, ttlMs: number): Promise<string> {
    const code = randomId(16);
    this.trackerLinkCodes.set(hashSecret(code), { info: { ...info }, expires: this.now() + ttlMs });
    return code;
  }
  async peekTrackerLinkCode(code: string): Promise<TrackerLinkCodeInfo | null> {
    const c = this.trackerLinkCodes.get(hashSecret(code));
    return c && c.expires > this.now() ? { ...c.info } : null;
  }
  async consumeTrackerLinkCode(code: string): Promise<TrackerLinkCodeInfo | null> {
    const key = hashSecret(code);
    const c = this.trackerLinkCodes.get(key);
    this.trackerLinkCodes.delete(key);
    return c && c.expires > this.now() ? { ...c.info } : null;
  }

  async setTrackerLinkCategory(id: string, category: TrackerCategory): Promise<void> {
    const l = this.trackerLinks.get(id);
    if (l) l.lastCategory = category;
  }
  async setTrackerLinkTargets(id: string, t: { contentNodeId: string | null; itemNodeId: string | null; projectNodeId: string | null }): Promise<void> {
    const l = this.trackerLinks.get(id);
    if (!l) return;
    l.contentNodeId = t.contentNodeId;
    l.itemNodeId = t.itemNodeId;
    l.projectNodeId = t.projectNodeId;
  }
  async claimTrackerLinkCategory(id: string, from: TrackerCategory | null, to: TrackerCategory | null): Promise<boolean> {
    const l = this.trackerLinks.get(id);
    if (!l || (l.lastCategory ?? null) !== from) return false;
    l.lastCategory = to;
    return true;
  }

  // ---- Owner notices (DESIGN.md 2.4, 3.9). Ids and kinds only. ----

  async addOwnerNotice(n: { githubId: number; kind: OwnerNotice["kind"]; subjectId: string; projectNodeId: string | null; now: number }): Promise<void> {
    this.requireKnownUser(n.githubId);
    this.ownerNotices.push({ id: this.ownerNoticeSeq++, githubId: n.githubId, kind: n.kind, subjectId: n.subjectId, projectNodeId: n.projectNodeId, createdAt: n.now });
  }
  async ownerNoticesFor(githubId: number): Promise<OwnerNotice[]> {
    return this.ownerNotices
      .filter((n) => n.githubId === githubId)
      .sort(newestFirst)
      .slice(0, OWNER_NOTICE_LIMIT)
      .map(toOwnerNotice);
  }
  async dismissOwnerNotices(githubId: number, ids?: number[]): Promise<OwnerNotice[]> {
    if (ids !== undefined && ids.length === 0) return [];
    const named = ids === undefined ? null : new Set(ids);
    const removed: (OwnerNotice & { githubId: number })[] = [];
    this.ownerNotices = this.ownerNotices.filter((n) => {
      const mine = n.githubId === githubId && (named === null || named.has(n.id));
      if (mine) removed.push(n);
      return !mine;
    });
    return removed.sort(newestFirst).map(toOwnerNotice);
  }

  // ---- Calendar feeds (the calendar contract). The token never reaches the store: only its hash does. ----

  async createCalendarFeed(githubId: number, tokenHash: string, label: string, sources: CalendarFeedSources, options: { maxActive?: number } = {}): Promise<CalendarFeedInfo> {
    this.requireKnownUser(githubId);
    // No await before the insert below, so the count and the insert cannot interleave with another create.
    if (options.maxActive !== undefined) {
      let active = 0;
      for (const f of this.calendarFeeds.values()) if (f.info.githubId === githubId && f.revokedAt === null) active++;
      if (active >= options.maxActive) throw new CalendarFeedLimitError(options.maxActive);
    }
    // The unique token_hash column refuses a second feed with the same hash, so the store refuses it too.
    for (const f of this.calendarFeeds.values()) {
      if (f.tokenHash === tokenHash) throw new Error("calendar feed token hash is already in use");
    }
    const now = isoTime(this.now());
    const info: CalendarFeedInfo = { id: randomId(), githubId, label, sources: copySources(sources), createdAt: now, updatedAt: now };
    this.calendarFeeds.set(info.id, { info, tokenHash, revokedAt: null });
    return copyFeed(info);
  }
  async listCalendarFeeds(githubId: number): Promise<CalendarFeedInfo[]> {
    // The map keeps insertion order. Reversing it first makes the stable sort put a later insert first on a tie in createdAt.
    return [...this.calendarFeeds.values()]
      .reverse()
      .filter((f) => f.info.githubId === githubId && f.revokedAt === null)
      .sort((a, b) => Date.parse(b.info.createdAt) - Date.parse(a.info.createdAt))
      .map((f) => copyFeed(f.info));
  }
  async calendarFeedForToken(tokenHash: string): Promise<CalendarFeedInfo | null> {
    for (const f of this.calendarFeeds.values()) {
      if (f.tokenHash === tokenHash && f.revokedAt === null) return copyFeed(f.info);
    }
    return null;
  }
  async updateCalendarFeed(githubId: number, id: string, change: { label: string; sources: CalendarFeedSources }): Promise<CalendarFeedInfo | null> {
    const f = this.calendarFeeds.get(id);
    if (!f || f.info.githubId !== githubId || f.revokedAt !== null) return null;
    f.info = { ...f.info, label: change.label, sources: copySources(change.sources), updatedAt: isoTime(this.now()) };
    return copyFeed(f.info);
  }
  async revokeCalendarFeed(githubId: number, id: string): Promise<boolean> {
    const f = this.calendarFeeds.get(id);
    if (!f || f.info.githubId !== githubId || f.revokedAt !== null) return false;
    f.revokedAt = isoTime(this.now());
    return true;
  }

  async close() {}

  private flagsFor(map: Map<string, MappingFlags>, id: string): MappingFlags {
    return map.get(id) ?? { ...DEFAULT_FLAGS };
  }

  /**
   * The foreign keys in migrations 009 and 010 refuse a row for a GitHub user with no users row. A row written here
   * for an unknown user is refused the same way. Called only where a row would actually be written.
   */
  private requireKnownUser(githubId: number): void {
    if (!this.users.has(githubId)) throw new Error("GitHub user is not known to the store");
  }

  private sortedRules(keep: (r: AutomationRule) => boolean): AutomationRule[] {
    return [...this.rules.values()]
      .filter(keep)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((r) => structuredClone(r));
  }

  private sortedTrackerLinks(keep: (l: TrackerLink) => boolean): TrackerLink[] {
    return [...this.trackerLinks.values()]
      .filter(keep)
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.id, b.id))
      .map((l) => ({ ...l }));
  }
}

const UNLINK_REASON = "The creator unlinked Discord";

function repoKey(channelId: string, repositoryFullName: string): string {
  return `${channelId}\u0000${repositoryFullName}`;
}

function pairKey(a: string, b: string): string {
  return `${a}\u0000${b}`;
}

/** Code-unit order: a deterministic tie-break for rows that share a timestamp. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Newest first, the higher id first on a tie: the order owner notices are listed and dismissed in. */
function newestFirst(a: OwnerNotice, b: OwnerNotice): number {
  return b.createdAt - a.createdAt || b.id - a.id;
}

function toOwnerNotice(n: OwnerNotice): OwnerNotice {
  return { id: n.id, kind: n.kind, subjectId: n.subjectId, projectNodeId: n.projectNodeId, createdAt: n.createdAt };
}

function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

function copySources(s: CalendarFeedSources): CalendarFeedSources {
  return { repos: [...s.repos], boards: [...s.boards] };
}

function copyFeed(info: CalendarFeedInfo): CalendarFeedInfo {
  return { ...info, sources: copySources(info.sources) };
}

function stripRepo(r: ChannelRepo & { createdAt: number }): ChannelRepo {
  return { channelId: r.channelId, repositoryFullName: r.repositoryFullName, repositoryNodeId: r.repositoryNodeId, defaultCategoryId: r.defaultCategoryId, linkedBy: r.linkedBy };
}

function pushDeviceView(d: PushDevice): PushDevice {
  return { id: d.id, githubId: d.githubId, label: d.label, createdAt: d.createdAt, lastSentAt: d.lastSentAt };
}
