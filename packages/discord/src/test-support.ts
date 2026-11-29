// Fakes for the Discord tests: an in-memory store with only the methods the adapter uses, and gateway fakes
// shaped like ActingGateways. Nothing here talks to GitHub or Discord.
import { NotFoundError, type ActingGateways, type Project, type ProjectItem } from "@open-project/core";
import type { ChannelFlags, ChannelMapping, Store } from "@open-project/store";
import { vi } from "vitest";
import { createDraftStore } from "./draft-store";
import type { DiscordDeps } from "./interactions";

export class FakeStore {
  links = new Map<string, number>();
  codes = new Map<string, string>();
  channels = new Map<string, ChannelMapping>();
  unlinked: string[] = [];

  async githubIdForDiscord(discordUserId: string) {
    return this.links.get(discordUserId) ?? null;
  }
  async linkDiscord(discordUserId: string, githubId: number) {
    this.links.set(discordUserId, githubId);
  }
  async createLinkCode(discordUserId: string, _ttlMs: number) {
    const code = `code${this.codes.size + 1}`;
    this.codes.set(code, discordUserId);
    return code;
  }
  async consumeLinkCode(code: string) {
    const d = this.codes.get(code) ?? null;
    this.codes.delete(code);
    return d;
  }
  async unlinkDiscord(discordUserId: string) {
    this.unlinked.push(discordUserId);
    this.links.delete(discordUserId);
  }
  async setChannelProject(m: ChannelMapping) {
    this.channels.set(m.channelId, m);
  }
  async getChannelProject(channelId: string) {
    return this.channels.get(channelId) ?? null;
  }
  async clearChannelProject(channelId: string) {
    this.channels.delete(channelId);
  }
  async channelsForProject(projectId: string) {
    return [...this.channels.values()].filter((m) => m.projectId === projectId);
  }
  flags = new Map<string, ChannelFlags>();
  async getChannelFlags(_kind: "discord" | "chat", id: string): Promise<ChannelFlags | null> {
    if (!this.channels.has(id)) return null;
    return { ...(this.flags.get(id) ?? { titlesDisabled: false, failureCount: 0, ownerNoticePending: false }) };
  }
  async setChannelFlags(f: { kind: "discord" | "chat"; id: string } & ChannelFlags) {
    if (!this.channels.has(f.id)) return;
    this.flags.set(f.id, { titlesDisabled: f.titlesDisabled, failureCount: f.failureCount, ownerNoticePending: f.ownerNoticePending });
  }
  asStore(): Store {
    return this as unknown as Store;
  }
}

export const draftItem = (id: string, title: string): ProjectItem => ({
  id,
  status: null,
  assignees: [],
  fields: [],
  content: { type: "DRAFT_ISSUE", id: `DI${id}`, title, body: "" },
});

export const issueItem = (id: string, repository: string, number: number, title: string, state = "OPEN"): ProjectItem => ({
  id,
  status: { id: "todo", name: "Todo" },
  assignees: [],
  fields: [],
  content: { type: "ISSUE", id: `IS${id}`, number, title, url: `https://github.com/${repository}/issues/${number}`, state, repository },
});

export function fixtureProject(items: ProjectItem[] = [draftItem("I1", "Write docs"), draftItem("I2", "Ship bot")]): Project {
  return {
    id: "P1",
    number: 1,
    title: "Roadmap",
    url: "https://github.com/orgs/o/projects/1",
    closed: false,
    public: false,
    owner: "o",
    status: { id: "F", options: [{ id: "todo", name: "Todo" }] },
    fields: [],
    items,
  } as Project;
}

/** Gateways shaped like ActingGateways. Each method is a vi.fn so tests can assert calls. */
export function fakeActing(over: { project?: Project; item?: ProjectItem; visibility?: "PUBLIC" | "PRIVATE"; readable?: boolean; publicProject?: boolean; itemProjectId?: string } = {}) {
  const project = over.project ?? fixtureProject();
  const projects = {
    findProjectId: vi.fn(async () => "P1"),
    getProject: vi.fn(async () => project),
    getProjectOwner: vi.fn(async () => {
      if (over.readable === false) throw new NotFoundError("not found");
      return "o";
    }),
    getItem: vi.fn(async () => {
      if (!over.item) throw new NotFoundError("not found");
      return { ...over.item, project: { id: over.itemProjectId ?? "P1", title: "Roadmap", url: "u" } };
    }),
    isPublic: vi.fn(async () => over.publicProject === true),
    createDraft: vi.fn(async (_p: string, title: string) => draftItem("I3", title)),
    promoteDraft: vi.fn(async () => issueItem("I1", "o/r", 4, "Write docs")),
  };
  const repos = {
    getRepo: vi.fn(async (owner: string, name: string) => ({ id: "R1", owner, name, nameWithOwner: `${owner}/${name}`, visibility: over.visibility ?? "PUBLIC" })),
  };
  return { projects, repos } as unknown as ActingGateways & {
    projects: typeof projects;
    repos: typeof repos;
  };
}

export function fakeDeps(opts: { linked?: boolean; mapped?: boolean; gw?: ReturnType<typeof fakeActing>; now?: { t: number } } = {}) {
  const store = new FakeStore();
  const clock = opts.now ?? { t: 1_000_000 };
  if (opts.linked !== false) store.links.set("d1", 7);
  if (opts.mapped !== false) {
    store.channels.set("c1", { channelId: "c1", guildId: "g1", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
  }
  const gw = opts.gw ?? fakeActing();
  const deps: DiscordDeps = {
    store: store.asStore(),
    forUser: vi.fn(async () => gw),
    installationIdForOwner: vi.fn(async () => 99),
    viewerCanRead: vi.fn(async () => true),
    publicUrl: "https://op.example",
    now: () => clock.t,
    drafts: createDraftStore(() => clock.t),
  };
  return { deps, store, gw, clock };
}
