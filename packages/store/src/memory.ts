import { randomId } from "./crypto";
import type { ChannelMapping, Store, UserRecord } from "./types";

/** In-process store for development and tests. Forgets everything on restart. */
export class MemoryStore implements Store {
  private deliveries = new Map<string, number>();
  private users = new Map<number, UserRecord>();
  private sessions = new Map<string, { githubId: number; expires: number }>();
  private linkCodes = new Map<string, { discordUserId: string; expires: number }>();
  private discordLinks = new Map<string, number>();
  private channels = new Map<string, ChannelMapping>();

  constructor(private readonly now: () => number = Date.now) {}

  async markDelivery(id: string) {
    if (this.deliveries.has(id)) return false;
    this.deliveries.set(id, this.now());
    // Keep the ledger bounded; GitHub only redelivers recent events.
    if (this.deliveries.size > 10_000) this.deliveries.delete(this.deliveries.keys().next().value!);
    return true;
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
    this.sessions.set(id, { githubId, expires: this.now() + ttlMs });
    return id;
  }
  async getSessionUser(id: string) {
    const s = this.sessions.get(id);
    if (!s || s.expires < this.now()) return null;
    return s.githubId;
  }
  async deleteSession(id: string) {
    this.sessions.delete(id);
  }

  async createLinkCode(discordUserId: string, ttlMs: number) {
    const code = randomId(16);
    this.linkCodes.set(code, { discordUserId, expires: this.now() + ttlMs });
    return code;
  }
  async consumeLinkCode(code: string) {
    const c = this.linkCodes.get(code);
    this.linkCodes.delete(code);
    return c && c.expires >= this.now() ? c.discordUserId : null;
  }
  async linkDiscord(discordUserId: string, githubId: number) {
    this.discordLinks.set(discordUserId, githubId);
  }
  async githubIdForDiscord(discordUserId: string) {
    return this.discordLinks.get(discordUserId) ?? null;
  }

  async setChannelProject(m: ChannelMapping) {
    this.channels.set(m.channelId, { ...m });
  }
  async getChannelProject(channelId: string) {
    return this.channels.get(channelId) ?? null;
  }
  async channelsForProject(projectId: string) {
    return [...this.channels.values()].filter((c) => c.projectId === projectId);
  }

  async close() {}
}
