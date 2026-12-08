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

/** The job event shape stored in the outbox. Same fields as sync's JobEvent; packages stay independent (DESIGN.md 4.3). */
export interface OutboxEvent {
  deliveryId: string;
  kind: string;
  subject: string;
  action: string;
  installationId: number | null;
  owner: string | null;
  nodeId: string | null;
  projectNodeId: string | null;
  contentNodeId: string | null;
  repositoryNodeId: string | null;
  headSha: string | null;
}

export interface ChannelRepo {
  channelId: string;
  repositoryFullName: string;
  repositoryNodeId: string;
  defaultCategoryId: string | null;
  linkedBy: number;
}

export interface DiscordSchedule {
  id: string;
  channelId: string;
  kind: "standup" | "report";
  localTime: string;
  timezone: string;
  createdBy: number;
  enabled: boolean;
  nextRunAt: number;
  lastRunAt: number | null;
  /** Set when the schedule is disabled by the app (for example, its creator unlinked Discord). Optional on input; null when unset. */
  disabledReason?: string | null;
}

export interface ChatChannel {
  id: string;
  platform: "slack" | "teams";
  projectNodeId: string;
  owner: string;
  installationId: number | null;
  webhookUrlSealed: string;
  linkedBy: number;
  createdAt: number;
}

export interface AutomationRule {
  id: string;
  owner: string;
  projectNodeId: string;
  name: string;
  enabled: boolean;
  definition: unknown;
  createdBy: number;
  disabledReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AutomationRun {
  id: number;
  ruleId: string;
  deliveryId: string;
  nodeId: string;
  status: "ok" | "failed" | "skipped_loop" | "skipped_rate" | "skipped_noop" | "paused_reauth";
  error: string | null;
  createdAt: number;
}

export interface ClaimJobsOptions {
  limit: number;
  now: number;
  leaseMs: number;
  /** Claim only jobs for this sink (the workflow task claims "workflow"). */
  sink?: string;
  /** Never claim jobs for these sinks (the outbox worker skips "workflow", which is not a sink, DESIGN.md 2.11). */
  excludeSinks?: string[];
}

/** Per-mapping flags (DESIGN.md 3.9 and 4.3). A mapping without stored flags reads false, 0 and false. */
export interface ChannelFlags {
  titlesDisabled: boolean;
  failureCount: number;
  ownerNoticePending: boolean;
}

/**
 * A tracker is an external ticket system (ADR 0012). Jira and Linear are native. "bridge" is the generic webhook
 * bridge for any other tool that can send and receive webhooks. Adding a provider means extending this union, adding
 * a new migration that replaces the provider CHECK constraints (a migration that has shipped is never edited), and
 * adding an adapter in packages/tracker.
 */
export type TrackerProvider = "jira" | "linear" | "bridge";

/** A status category as the store keeps it: todo, in_progress or done (the same values as tracker StatusCategory). */
export type TrackerCategory = "todo" | "in_progress" | "done";

/** An owner notice: something that broke for a person's channel mapping, which they must see once (DESIGN.md 2.4, 3.9). */
export interface OwnerNotice {
  id: number;
  kind: "discord-unmapped" | "discord-titles-off" | "chat-titles-off";
  /** The channel id the notice is about. Never sent to the browser. */
  subjectId: string;
  projectNodeId: string | null;
  createdAt: number;
}

/**
 * A link between an external ticket (a Jira issue, a Linear issue) and a GitHub item (ADR 0012). It holds ids and
 * keys only: no titles, bodies or comments from either side. One link per external ticket.
 */
export interface TrackerLink {
  /** SHA-256 hex of `${provider}|${externalId}`. The sink name is tracker:<id>. */
  id: string;
  provider: TrackerProvider;
  /** The ticket's id in its tracker: a Jira issue id, or a Linear issue uuid. */
  externalId: string;
  /** The human key, for example "PHQ-12" or "ENG-12". */
  externalKey: string;
  externalUrl: string;
  githubKind: "draft" | "issue" | "discussion";
  /** The organisation or user login that owns the repository or project. */
  owner: string;
  /** "owner/name" for an issue or discussion. Null for a draft. */
  repository: string | null;
  /** The issue or discussion node id, or the content node id of a draft. */
  contentNodeId: string | null;
  /** The ProjectV2Item node id, when the item is on a board. It survives promotion of a draft. */
  itemNodeId: string | null;
  projectNodeId: string | null;
  /** Route setting copied at creation: a status change in the tracker is written to the board's Status field (ADR 0012). */
  syncStatus: boolean;
  /** The GitHub id of the person whose token created the item. Every later read of it is made as this person. */
  createdBy: number;
  createdAt: number;
  /**
   * The category the outbound sink last sent or saw (ADR 0012). Null until the first send. The bridge cannot be read
   * back, so its sink decides what changed from this value. Optional so that code which builds a link need not set it.
   */
  lastCategory?: TrackerCategory | null;
  /**
   * The route's allowPublic setting, copied at creation (D55). A status write into a PUBLIC board or repository needs
   * it. Optional for callers that build a link without it; the store reads a missing value as false.
   */
  allowPublic?: boolean;
  /**
   * The identity of the route that created the link: provider, project, kind and target. Status writes and outbound
   * sends stop when no configured route has this key any more (default-deny). Null for links made before the key existed.
   */
  routeKey?: string | null;
}

/** A tracker person linked to a GitHub user (ADR 0003, ADR 0012). Ids only. */
export interface TrackerAccount {
  provider: TrackerProvider;
  externalAccountId: string;
  githubId: number;
  linkedAt: number;
}

/**
 * What a one-time tracker link code stands for. The display name is shown on the confirm page, so the person can
 * see whose account is asking. It lasts only as long as the code.
 */
export interface TrackerLinkCodeInfo {
  provider: TrackerProvider;
  externalAccountId: string;
  displayName: string;
}

/**
 * What a calendar feed reads, as references: "owner/name" repositories and "owner/number" boards, exactly as typed.
 * No GitHub content is stored with them.
 */
export interface CalendarFeedSources {
  /** "owner/name" repository references, as typed (trimmed, de-duplicated, in the order given). */
  repos: string[];
  /** "owner/number" board references (the project number as in the project URL). */
  boards: string[];
}

/**
 * A calendar feed as the store returns it. The token is not in this shape, and neither is its hash: the server shows the
 * token once, and the store keeps only the hash, which calendarFeedForToken looks up (the calendar contract).
 */
/** A create would take the person past their limit of active calendar feeds. */
export class CalendarFeedLimitError extends Error {
  constructor(public readonly maxActive: number) {
    super(`You can have at most ${maxActive} calendar feeds`);
    this.name = "CalendarFeedLimitError";
  }
}

export interface CalendarFeedInfo {
  id: string;
  /** The person who owns the feed. */
  githubId: number;
  /** 1 to 80 characters. */
  label: string;
  sources: CalendarFeedSources;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. Moves when the label or the sources change. */
  updatedAt: string;
}

/** A chat platform with inbound commands (D18). */
export type ChatPlatform = "slack" | "teams";

/** A chat channel's command target: the project its commands work on (D18). Ids only. */
export interface ChatInboundChannel {
  platform: ChatPlatform;
  /** Slack team id, or Teams tenant id. */
  workspaceId: string;
  channelId: string;
  projectNodeId: string;
  owner: string;
  linkedBy: number;
}

/** A Teams outgoing webhook endpoint (D18). The security token is sealed and never leaves the store's caller unopened. */
export interface TeamsEndpoint {
  id: string;
  label: string;
  /** The sealed security token, or null until the person adds it. */
  secretSealed: string | null;
  createdBy: number;
  createdAt: number;
}

/** A work-in-progress limit on one board column: an option of a single-select field (Status or another). */
export interface ColumnLimit {
  projectNodeId: string;
  fieldId: string;
  optionId: string;
  limit: number;
  setBy: number;
}

/** One browser registered for push notifications (ADR 0015). The endpoint and keys are kept out of this view. */
export interface PushDevice {
  id: string;
  githubId: number;
  /** "Chrome on macOS", made from the browser's user agent when it registered. */
  label: string;
  createdAt: number;
  lastSentAt: number | null;
}

/** A device with what sending to it needs. Only the push sink reads these. */
export interface PushTarget extends PushDevice {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Why a person is notified; each kind has its own switch. */
export type PushCategory = "review_requested" | "assigned" | "mentioned";

export interface PushPreferences {
  reviewRequested: boolean;
  assigned: boolean;
  mentioned: boolean;
}

/** A person keeps at most this many devices; registering one more drops the one registered longest ago. */
export const MAX_PUSH_DEVICES = 10;

/** Which way a synced comment went: a GitHub comment copied to the ticket, or a ticket comment copied to GitHub. */
export type TrackerCommentDirection = "to_tracker" | "to_github";

export interface Store {
  // Delivery ledger and outbox: one transaction (DESIGN.md 6.2). Resolves false for a duplicate delivery.
  // An empty sink list records the delivery only. markDelivery is gone: this is the only ledger write.
  enqueueEvent(input: { deliveryId: string; eventName: string; event: OutboxEvent; sinks: string[]; now: number }): Promise<boolean>;
  /** The subset of these delivery ids (X-GitHub-Delivery guids) already in the ledger. */
  knownDeliveries(deliveryIds: string[]): Promise<Set<string>>;
  claimJobs(o: ClaimJobsOptions): Promise<{ id: string; sink: string; attempts: number; event: OutboxEvent }[]>;
  completeJob(id: string): Promise<void>;
  failJob(id: string, o: { error: string; nextAttemptAt: number; dead: boolean }): Promise<void>;

  // Discord unlinking removes the project and repository mappings the user linked, and disables their schedules.
  // A removed mapping is not kept with titles off: the reconcile would otherwise restore titles once the person's
  // GitHub account could still read the project, which the unlink was meant to stop (ADR 0007).
  unlinkDiscord(discordUserId: string): Promise<void>;

  // Discord channel mappings
  clearChannelProject(channelId: string): Promise<void>;
  setChannelRepo(r: ChannelRepo): Promise<void>;
  removeChannelRepo(channelId: string, repositoryFullName: string): Promise<void>;
  reposForChannel(channelId: string): Promise<ChannelRepo[]>;
  channelsForRepo(repositoryNodeId: string): Promise<ChannelRepo[]>;

  // Discord schedules
  upsertSchedule(s: DiscordSchedule): Promise<void>;
  deleteSchedule(id: string): Promise<void>;
  schedulesForChannel(channelId: string): Promise<DiscordSchedule[]>;
  /** Advances nextRunAt atomically. */
  claimDueSchedules(now: number, limit: number): Promise<DiscordSchedule[]>;
  /**
   * The schedule runner's write-back after a claimed run. Applies only while the row still holds the claim:
   * it exists, is enabled, and its nextRunAt is still the lease. A schedule deleted, disabled or rescheduled
   * during the run is left alone. A disabledReason also disables the schedule. Resolves whether it applied.
   */
  finishScheduleRun(id: string, leaseNextRunAt: number, patch: { nextRunAt: number; lastRunAt?: number; disabledReason?: string }): Promise<boolean>;
  /** Schedules a person created, so logout can disable them with a reason (DESIGN.md 5.9, rule 30). */
  schedulesForCreator(githubId: number): Promise<DiscordSchedule[]>;

  // Mapping flags and listing
  setChannelFlags(f: { kind: "discord" | "chat"; id: string; titlesDisabled: boolean; failureCount: number; ownerNoticePending: boolean }): Promise<void>;
  /** Writes only the failure count. A concurrent write of the other flags is not overwritten. */
  setChannelFailureCount(kind: "discord" | "chat", id: string, failureCount: number): Promise<void>;
  /**
   * Sets titles off and an owner notice pending, only while titles are on. Resolves true when this call made the change, so
   * the caller writes the owner notice exactly once per transition (a concurrent second call resolves false).
   */
  markChannelTitlesOff(kind: "discord" | "chat", id: string): Promise<boolean>;
  /** Writes only the owner-notice pending flag. The other flags are not changed. */
  setChannelOwnerNoticePending(kind: "discord" | "chat", id: string, pending: boolean): Promise<void>;
  /** The flags of one mapping, or null when the mapping does not exist. */
  getChannelFlags(kind: "discord" | "chat", id: string): Promise<ChannelFlags | null>;
  listAllMappings(): Promise<{ kind: "discord" | "chat"; id: string; projectNodeId: string | null; linkedBy: number }[]>;

  // Discussion-to-issue links (ids only)
  /** Idempotent for the same pair; throws for a different issue. */
  linkDiscussionIssue(discussionId: string, issueId: string, linkedBy: number): Promise<void>;
  issueForDiscussion(discussionId: string): Promise<{ issueId: string; linkedBy: number } | null>;
  discussionForIssue(issueId: string): Promise<{ discussionId: string } | null>;

  // Chat channels
  setChatChannel(c: ChatChannel): Promise<void>;
  deleteChatChannel(id: string): Promise<void>;
  getChatChannel(id: string): Promise<ChatChannel | null>;
  chatChannelsForProject(projectNodeId: string): Promise<ChatChannel[]>;

  // Automation
  saveRule(r: AutomationRule): Promise<void>;
  getRule(id: string): Promise<AutomationRule | null>;
  rulesForProject(projectNodeId: string): Promise<AutomationRule[]>;
  rulesForOwner(owner: string): Promise<AutomationRule[]>;
  /** Rules a person created, so logout can disable them with a reason (DESIGN.md 5.9, rule 30). */
  rulesForCreator(githubId: number): Promise<AutomationRule[]>;
  deleteRule(id: string): Promise<void>;
  recordRun(r: { ruleId: string; deliveryId: string; nodeId: string; status: AutomationRun["status"]; error: string | null; now: number }): Promise<void>;
  countRunsSince(ruleId: string, sinceMs: number): Promise<number>;
  /** The loop guard's read. A "failed" run wrote nothing to loop on, so it does not count (a retry may run). */
  hasRecentRunForNode(ruleId: string, nodeId: string, sinceMs: number): Promise<boolean>;
  listRuns(ruleId: string, limit: number): Promise<AutomationRun[]>;

  // Installations
  upsertInstallation(i: { installationId: number; accountLogin: string; status: "active" | "suspended" | "deleted"; now: number }): Promise<void>;
  installationStatus(installationId: number): Promise<string | null>;
  /** Nulls installation_id on Discord and chat mappings. */
  clearInstallation(installationId: number): Promise<void>;

  // Sync metadata
  setWatermark(scope: string, cursor: string | null, reconciledAt: number): Promise<void>;
  getWatermark(scope: string): Promise<{ cursor: string | null; reconciledAt: number } | null>;

  // Pruning (DESIGN.md 6.3). trackerPendingDays defaults to 7 when omitted (ADR 0012).
  prune(o: { now: number; deliveryDays: number; doneJobDays: number; deadJobDays: number; runDays: number; trackerPendingDays?: number }): Promise<Record<string, number>>;

  // GitHub identities
  upsertUser(user: UserRecord): Promise<void>;
  getUser(githubId: number): Promise<UserRecord | null>;

  // Web sessions
  createSession(githubId: number, ttlMs: number): Promise<string>;
  getSessionUser(sessionId: string): Promise<number | null>;
  deleteSession(sessionId: string): Promise<void>;

  // Slack and Teams ↔ GitHub identity linking (D18, ADR 0013). externalUserId is "<workspace id>:<user id>". A signed-in
  // person makes a code in the web app and types it in chat; the code is stored hashed and spent on first use.
  createChatLinkCode(githubId: number, ttlMs: number): Promise<string>;
  /** The GitHub id the code was made for, spending the code. Null for an unknown, used or expired code. */
  consumeChatLinkCode(code: string): Promise<number | null>;
  linkChatIdentity(platform: ChatPlatform, externalUserId: string, githubId: number): Promise<void>;
  githubIdForChatIdentity(platform: ChatPlatform, externalUserId: string): Promise<number | null>;
  /**
   * Removes the link and every chat command channel the person set, so commands stop acting as them (ADR 0007, as for
   * Discord unlinking). Their other chat identities stay linked.
   */
  unlinkChatIdentity(platform: ChatPlatform, externalUserId: string): Promise<void>;
  /** The chat identities linked to a GitHub account, for the settings page. */
  chatIdentitiesFor(githubId: number): Promise<{ platform: ChatPlatform; externalUserId: string; linkedAt: number }[]>;

  // Chat command channels (D18)
  setChatInboundChannel(c: ChatInboundChannel): Promise<void>;
  getChatInboundChannel(platform: ChatPlatform, workspaceId: string, channelId: string): Promise<ChatInboundChannel | null>;

  // Teams outgoing webhook endpoints (D18)
  createTeamsEndpoint(e: { label: string; createdBy: number }): Promise<TeamsEndpoint>;
  getTeamsEndpoint(id: string): Promise<TeamsEndpoint | null>;
  listTeamsEndpoints(createdBy: number): Promise<TeamsEndpoint[]>;
  /** Sets the sealed token on the person's own endpoint. False when it is not theirs or does not exist. */
  setTeamsEndpointSecret(createdBy: number, id: string, secretSealed: string): Promise<boolean>;
  /** Deletes the person's own endpoint. False when it is not theirs or does not exist. */
  deleteTeamsEndpoint(createdBy: number, id: string): Promise<boolean>;

  // Discord ↔ GitHub identity linking (plan §8.3)
  createLinkCode(discordUserId: string, ttlMs: number): Promise<string>;
  consumeLinkCode(code: string): Promise<string | null>;
  /** The Discord user a live link code belongs to, without consuming it (shown on the confirm page). */
  peekLinkCode(code: string): Promise<string | null>;
  linkDiscord(discordUserId: string, githubId: number): Promise<void>;
  githubIdForDiscord(discordUserId: string): Promise<number | null>;
  /** Whether any Discord account is linked to this GitHub account (the setup checklist). */
  hasDiscordLink(githubId: number): Promise<boolean>;

  // Discord channel ↔ GitHub project
  setChannelProject(mapping: ChannelMapping): Promise<void>;
  getChannelProject(channelId: string): Promise<ChannelMapping | null>;
  channelsForProject(projectId: string): Promise<ChannelMapping[]>;

  // Tracker links (ADR 0012). Ids and keys only; GitHub owns the item.
  /** Inserts the link. Resolves false when the external ticket already has one; the first link wins. */
  createTrackerLink(link: TrackerLink): Promise<boolean>;
  getTrackerLink(id: string): Promise<TrackerLink | null>;
  getTrackerLinkForExternal(provider: TrackerProvider, externalId: string): Promise<TrackerLink | null>;
  /** The links whose item or content node id is one of these ids. An empty list resolves []. */
  trackerLinksForNodes(nodeIds: string[]): Promise<TrackerLink[]>;
  trackerLinksForProject(projectNodeId: string): Promise<TrackerLink[]>;
  deleteTrackerLink(id: string): Promise<void>;
  /**
   * Deletes the link only while it is still an unfilled reservation made at `createdAt` (no content, item or project id).
   * A replacement or a failure release uses this, so a concurrent attempt's newer reservation is never deleted. Resolves
   * whether a row was deleted.
   */
  releaseTrackerReservation(id: string, createdAt: number): Promise<boolean>;
  /** Records the category the sink last sent or saw. A missing id is not an error. */
  setTrackerLinkCategory(id: string, category: TrackerCategory): Promise<void>;
  /**
   * Sets the GitHub side of a reserved link: the content, board item and project ids, once the GitHub write has
   * happened (ADR 0012, D61). A missing id is not an error.
   */
  setTrackerLinkTargets(id: string, t: { contentNodeId: string | null; itemNodeId: string | null; projectNodeId: string | null }): Promise<void>;
  /**
   * Compare-and-set on the recorded category: sets it to `to` only while it still equals `from` (null is the value
   * before the first send). `to` may be null, which releases a claim that a failed send must give back. Resolves
   * whether this call made the change. Two outbound jobs for one link cannot both claim the same change.
   */
  claimTrackerLinkCategory(id: string, from: TrackerCategory | null, to: TrackerCategory | null): Promise<boolean>;

  // Tracker pending creations: a ticket whose creator has no tracker link yet. Ids only (ADR 0012).
  /** Upserts on (provider, externalId). */
  addTrackerPending(p: { provider: TrackerProvider; externalId: string; accountId: string; now: number }): Promise<void>;
  /** The external ids waiting for one tracker account. Reads only: a row leaves when removeTrackerPending runs for it. */
  listTrackerPending(provider: TrackerProvider, accountId: string): Promise<string[]>;
  /** Removes one waiting ticket once its creation job is stored. A missing row is not an error. */
  removeTrackerPending(provider: TrackerProvider, externalId: string): Promise<void>;
  /** Whether a ticket is waiting for its creator to link. */
  trackerPendingExists(provider: TrackerProvider, externalId: string): Promise<boolean>;

  // Tracker accounts (ADR 0003, ADR 0012)
  /**
   * Links a tracker account to a GitHub user. Resolves true when the row is written. Resolves false, and writes
   * nothing, when the account already belongs to a different GitHub user: a link is never re-pointed (rule c).
   * The same user again is true.
   */
  setTrackerAccount(a: TrackerAccount): Promise<boolean>;
  getTrackerAccount(provider: TrackerProvider, externalAccountId: string): Promise<TrackerAccount | null>;
  trackerAccountsForGithubId(githubId: number): Promise<TrackerAccount[]>;
  /** Removes one GitHub user's links to one tracker. Resolves how many rows were removed. */
  deleteTrackerAccountsFor(githubId: number, provider: TrackerProvider): Promise<number>;

  // One-time tracker link codes. Stored as SHA-256, as Discord link codes are (ADR 0010).
  createTrackerLinkCode(info: TrackerLinkCodeInfo, ttlMs: number): Promise<string>;
  /** What a live code stands for, without consuming it. */
  peekTrackerLinkCode(code: string): Promise<TrackerLinkCodeInfo | null>;
  /** Consumes a live code. A second call returns null. */
  consumeTrackerLinkCode(code: string): Promise<TrackerLinkCodeInfo | null>;

  // Owner notices (DESIGN.md 2.4, 3.9). A notice is written to the person who linked the mapping, and it is
  // cleared only when they dismiss it. Ids and kinds only: no channel names, titles or messages.
  addOwnerNotice(n: { githubId: number; kind: OwnerNotice["kind"]; subjectId: string; projectNodeId: string | null; now: number }): Promise<void>;
  /** The person's notices, newest first, at most 50. */
  ownerNoticesFor(githubId: number): Promise<OwnerNotice[]>;
  /**
   * Deletes the person's notices and resolves the ones removed. With ids, only those notices are deleted (a notice
   * the person never saw survives). Without ids, every notice the person has is deleted.
   */
  dismissOwnerNotices(githubId: number, ids?: number[]): Promise<OwnerNotice[]>;

  // Calendar feeds: a person's personal iCalendar subscription (the calendar contract). The store never receives the
  // token. It receives only the token's SHA-256, and a revoked feed keeps its row but stops resolving.
  /**
   * With `maxActive`, the count of the person's active feeds and the insert are one step: a create that would make more
   * than `maxActive` active feeds throws CalendarFeedLimitError, however many creates run at once.
   */
  createCalendarFeed(githubId: number, tokenHash: string, label: string, sources: CalendarFeedSources, options?: { maxActive?: number }): Promise<CalendarFeedInfo>;
  /** The person's active feeds, newest first. Revoked feeds are left out. */
  listCalendarFeeds(githubId: number): Promise<CalendarFeedInfo[]>;
  /** The active feed a token hash belongs to, or null for an unknown or a revoked hash. */
  calendarFeedForToken(tokenHash: string): Promise<CalendarFeedInfo | null>;
  /**
   * Changes the label and the sources of the person's active feed, and sets updatedAt. The token and its hash do not
   * change. Resolves null when the feed is not this person's, or is revoked.
   */
  updateCalendarFeed(githubId: number, id: string, change: { label: string; sources: CalendarFeedSources }): Promise<CalendarFeedInfo | null>;
  /** Revokes the person's active feed. The row stays. Resolves true when an active feed was revoked. */
  revokeCalendarFeed(githubId: number, id: string): Promise<boolean>;

  close(): Promise<void>;

  // Board column limits (migration 013). Ids only; the routes check access with GitHub.
  /** The project's column limits, for every field. */
  columnLimits(projectNodeId: string): Promise<ColumnLimit[]>;
  /** Sets one column's limit (1 to 999), or removes it when limit is null. */
  setColumnLimit(input: { projectNodeId: string; fieldId: string; optionId: string; limit: number | null; setBy: number }): Promise<void>;

  // Personal push notifications (migration 014, ADR 0015). Endpoints and keys are sealed in Postgres.
  /** Registers a browser, or re-registers it (same endpoint) for this person with new keys and label. */
  addPushDevice(input: { githubId: number; endpoint: string; keys: { p256dh: string; auth: string }; label: string }): Promise<PushDevice>;
  /** A person's devices, oldest first. */
  pushDevices(githubId: number): Promise<PushDevice[]>;
  /** A person's devices with their endpoints and keys, for sending. */
  pushTargets(githubId: number): Promise<PushTarget[]>;
  /** Removes a device: the person's own (githubId), or any (null) when the push service says it is gone. */
  removePushDevice(githubId: number | null, id: string): Promise<boolean>;
  markPushSent(id: string, at: number): Promise<void>;
  /** All on when the person has set nothing. */
  pushPreferences(githubId: number): Promise<PushPreferences>;
  setPushPreferences(githubId: number, preferences: PushPreferences): Promise<void>;
  /** Of these people, the ones with a device and this kind of notification on. */
  pushRecipients(githubIds: number[], category: PushCategory): Promise<number[]>;
  /** The GitHub ids of open.project users with these logins, ignoring case. */
  githubIdsForLogins(logins: string[]): Promise<number[]>;

  // Tracker comment sync (migration 015, ADR 0012 D68). Ids only.
  /** Claims one comment's copy. False when it was already claimed: the copy is posted, or being posted, already. */
  claimTrackerComment(linkId: string, direction: TrackerCommentDirection, sourceId: string): Promise<boolean>;
  /** Gives a claim back after the copy failed, so the retry posts it. */
  releaseTrackerComment(linkId: string, direction: TrackerCommentDirection, sourceId: string): Promise<void>;
}
