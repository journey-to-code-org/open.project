// Chat channel mappings (DESIGN.md 3.10, 5.9, D43): access checks as the caller, sealed URLs, no URL out.
import { randomBytes } from "node:crypto";
import { GitHubRequestError, NotFoundError, type ActingGateways } from "@open-project/core";
import { MemoryStore, TokenCipher } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { ChatAccessError, ChatChannels, ChatInputError, chatChannelId, type ChatChannelsDeps } from "./channels";

const SLACK = "https://hooks.slack.com/services/T00000000/B00000000/SECRETSECRETSECRET";
const SLACK2 = "https://hooks.slack.com/services/T00000000/B00000001/OTHERSECRETSECRET";

/** People 7 and 8 can read P1 (owned by "o"); everyone else gets GitHub's not-found answer. */
function gatewaysFor(githubId: number, opts: { readers?: number[]; writers?: number[] | null; readError?: Error } = {}): ActingGateways {
  const readers = opts.readers ?? [7, 8];
  const projects: Record<string, unknown> = {
    getProjectOwner: vi.fn(async (id: string) => {
      if (opts.readError) throw opts.readError;
      if (id === "P1" && readers.includes(githubId)) return "o";
      throw new NotFoundError(`Project ${id}`);
    }),
  };
  if (opts.writers !== null && opts.writers !== undefined) {
    const writers = opts.writers;
    projects.viewerCanUpdate = vi.fn(async () => writers.includes(githubId));
  }
  return { projects } as unknown as ActingGateways;
}

function setup(opts: Parameters<typeof gatewaysFor>[1] & { installationIdForOwner?: ChatChannelsDeps["installationIdForOwner"] } = {}) {
  const store = new MemoryStore();
  const cipher = new TokenCipher(randomBytes(32).toString("hex"));
  const forUser = vi.fn(async (id: number) => gatewaysFor(id, opts));
  const channels = new ChatChannels({ store, cipher, forUser, now: () => 1_700_000_000_000, installationIdForOwner: opts.installationIdForOwner });
  return { store, cipher, forUser, channels };
}

describe("ChatChannels.create", () => {
  it("refuses a project the caller cannot read, and stores nothing", async () => {
    const { channels, store } = setup();
    await expect(channels.create(9, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" })).rejects.toBeInstanceOf(ChatAccessError);
    expect(await store.chatChannelsForProject("P1")).toEqual([]);
    expect(await store.listAllMappings()).toEqual([]);
  });

  it("treats a GitHub 403 as no access", async () => {
    const { channels } = setup({ readError: new GitHubRequestError(403, "forbidden") });
    await expect(channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("rethrows other GitHub errors", async () => {
    const { channels } = setup({ readError: new GitHubRequestError(502, "GitHub is unavailable") });
    await expect(channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" })).rejects.toBeInstanceOf(GitHubRequestError);
  });

  it("refuses a URL outside the allowlist before reading GitHub, without repeating the URL", async () => {
    const { channels, forUser } = setup();
    const err = await channels.create(7, { platform: "slack", webhookUrl: "https://evil.example/services/T/B/SECRET", projectNodeId: "P1", owner: "" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChatInputError);
    expect((err as Error).message).not.toContain("SECRET");
    expect(forUser).not.toHaveBeenCalled();
  });

  it("stores the URL sealed (not equal to the input), with the SHA-256 id, the GitHub owner and the linker", async () => {
    const { channels, store, cipher } = setup({ installationIdForOwner: async (owner) => (owner === "o" ? 42 : null) });
    const { id } = await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    expect(id).toBe(chatChannelId("P1", "slack", SLACK));
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    const row = (await store.getChatChannel(id))!;
    expect(row.webhookUrlSealed).not.toBe(SLACK);
    expect(row.webhookUrlSealed).not.toContain("hooks.slack.com");
    expect(cipher.open(row.webhookUrlSealed)).toBe(SLACK);
    expect(row).toMatchObject({ platform: "slack", projectNodeId: "P1", owner: "o", installationId: 42, linkedBy: 7, createdAt: 1_700_000_000_000 });
  });

  it("refuses an owner that differs from GitHub's", async () => {
    const { channels } = setup();
    await expect(channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "someone-else" })).rejects.toBeInstanceOf(ChatInputError);
    await expect(channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "O" })).resolves.toHaveProperty("id");
  });

  it("gives the same URL on another project or platform a different id, and keeps the first linker on a repeat", async () => {
    expect(chatChannelId("P1", "slack", SLACK)).not.toBe(chatChannelId("P2", "slack", SLACK));
    expect(chatChannelId("P1", "slack", SLACK)).not.toBe(chatChannelId("P1", "teams", SLACK));
    const { channels, store } = setup();
    const a = await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    const b = await channels.create(8, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    expect(b.id).toBe(a.id);
    expect((await store.getChatChannel(a.id))!.linkedBy).toBe(7);
  });
});

describe("ChatChannels.list", () => {
  it("lists id, platform and createdAt only, never the URL", async () => {
    const { channels } = setup();
    await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    const listed = await channels.list(8, "P1");
    expect(listed).toEqual([{ id: chatChannelId("P1", "slack", SLACK), platform: "slack", createdAt: 1_700_000_000_000 }]);
    expect(JSON.stringify(listed)).not.toContain("hooks");
  });

  it("refuses a caller who cannot read the project", async () => {
    const { channels } = setup();
    await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    await expect(channels.list(9, "P1")).rejects.toBeInstanceOf(ChatAccessError);
  });
});

describe("ChatChannels.remove", () => {
  it("lets a reader with write access remove a channel someone else added", async () => {
    const { channels, store } = setup({ writers: [8] });
    const { id } = await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    await channels.remove(8, id);
    expect(await store.getChatChannel(id)).toBeNull();
  });

  it("refuses a reader without write access, even the creator", async () => {
    const { channels, store } = setup({ writers: [8] });
    const { id } = await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    await expect(channels.remove(7, id)).rejects.toBeInstanceOf(ChatAccessError);
    expect(await store.getChatChannel(id)).not.toBeNull();
  });

  it("answers not found to a caller who cannot read the project, and for an unknown id", async () => {
    const { channels, store } = setup({ writers: [7, 8, 9] });
    const { id } = await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    await expect(channels.remove(9, id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(channels.remove(7, "0".repeat(64))).rejects.toBeInstanceOf(NotFoundError);
    expect(await store.getChatChannel(id)).not.toBeNull();
  });

  it("without a write check in core, lets only the creator who can still read remove it (fail closed for others)", async () => {
    const { channels, store } = setup({ writers: null });
    const mine = await channels.create(7, { platform: "slack", webhookUrl: SLACK, projectNodeId: "P1", owner: "" });
    const theirs = await channels.create(8, { platform: "slack", webhookUrl: SLACK2, projectNodeId: "P1", owner: "" });
    await expect(channels.remove(7, theirs.id)).rejects.toBeInstanceOf(ChatAccessError);
    await channels.remove(7, mine.id);
    expect(await store.getChatChannel(mine.id)).toBeNull();
    expect(await store.getChatChannel(theirs.id)).not.toBeNull();
  });
});
