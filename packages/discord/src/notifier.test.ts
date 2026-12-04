// Notifier audience rule (DESIGN.md 3.9, D8, D9, D31): titles and activity only for PUBLIC repositories, read as
// the linking person, re-checked on each send with a 5-minute cache. Failures are logged, and the per-channel
// sink throws so that only the failing channel's job retries.
import type { ActingGateways, ProjectItem } from "@open-project/core";
import type { JobEvent } from "@open-project/sync";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "@open-project/store";
import { AUDIENCE_CACHE_MS, deliverToChannel, discordChannelSink, discordNotifier, discordSinkNames, type NotifierDeps } from "./notifier";
import { customIds, gateConfig, gateways, HEAD, pullDetail, releaseInfo } from "./test-fixtures";
import { draftItem, fakeActing, FakeStore, issueItem } from "./test-support";

const redacted: ProjectItem = { id: "PVTI_1", status: null, assignees: [], fields: [], content: { type: "REDACTED" } };

const event = (over: Partial<JobEvent> = {}): JobEvent => ({
  deliveryId: "delivery-1",
  kind: "projects_v2_item.edited",
  subject: "project_item",
  action: "edited",
  installationId: 99,
  owner: "o",
  nodeId: "PVTI_1",
  projectNodeId: "P1",
  contentNodeId: "I_1",
  repositoryNodeId: null,
  headSha: null,
  ...over,
});

function setup(
  opts: {
    item?: ProjectItem;
    visibility?: "PUBLIC" | "PRIVATE";
    readable?: boolean;
    send?: (channelId: string, content: string) => Promise<void>;
    channels?: string[];
  } = {},
) {
  const store = new FakeStore();
  for (const channelId of opts.channels ?? ["c1"]) {
    store.channels.set(channelId, { channelId, guildId: "g1", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
  }
  const gw = fakeActing({ item: opts.item ?? issueItem("PVTI_1", "o/r", 4, "Write docs"), visibility: opts.visibility ?? "PUBLIC", readable: opts.readable });
  const send = vi.fn(opts.send ?? (async (_channelId: string, _content: string) => {}));
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const clock = { t: 1_000_000 };
  const deps: NotifierDeps = {
    store: store.asStore(),
    forUser: vi.fn(async () => gw as unknown as ActingGateways),
    send,
    log,
    now: () => clock.t,
  };
  return { deps, store, gw, send, log, clock };
}

describe("notifier audience rule", () => {
  it("names a PUBLIC repository item, reads it as the linking person, and never names the actor", async () => {
    const { deps, send, gw } = setup();
    const r = await deliverToChannel(deps, "c1", event());
    expect(r).toBe("sent");
    expect(deps.forUser).toHaveBeenCalledWith(7);
    expect(gw.repos.getRepo).toHaveBeenCalledWith("o", "r");
    expect(send).toHaveBeenCalledWith("c1", "Someone updated 🟢 [o/r#4](<https://github.com/o/r/issues/4>) Write docs → **Todo**");
  });

  it("produces no output for a PRIVATE repository, not even generic text", async () => {
    const { deps, send, log } = setup({ visibility: "PRIVATE" });
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ reason: "repository is not public" }), expect.any(String));
  });

  it("does not put the title in its logs", async () => {
    const { deps, log } = setup({ visibility: "PRIVATE" });
    await deliverToChannel(deps, "c1", event());
    expect(JSON.stringify(log.info.mock.calls)).not.toContain("Write docs");
  });

  it("sends nothing for a REDACTED item, because its repository cannot be checked", async () => {
    const { deps, send } = setup({ item: redacted });
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing for drafts, which are not repository content", async () => {
    const { deps, send } = setup({ item: draftItem("PVTI_1", "Secret plan") });
    await deliverToChannel(deps, "c1", event());
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing when the linking person can no longer read the project", async () => {
    const { deps, send, log } = setup({ readable: false });
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ reason: "linking person cannot read the project" }), expect.any(String));
  });

  it("sends nothing for a deleted item, because it cannot be checked", async () => {
    const { deps, send, gw } = setup();
    await deliverToChannel(deps, "c1", event({ action: "deleted" }));
    expect(send).not.toHaveBeenCalled();
    expect(gw.projects.getItem).not.toHaveBeenCalled();
  });

  it("adds the status only for edits", async () => {
    const created = setup();
    await deliverToChannel(created.deps, "c1", event({ action: "created" }));
    expect(created.send.mock.calls[0]?.[1]).not.toContain("→");
    expect(created.send.mock.calls[0]?.[1]).toContain("added");
  });

  it("skips a channel whose mapping now points at another project", async () => {
    const { deps, store, send } = setup();
    store.channels.get("c1")!.projectId = "P2";
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("skips a channel that no longer tracks a project", async () => {
    const { deps, store, send } = setup();
    await store.clearChannelProject("c1");
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("skips a repository name that is not owner/name", async () => {
    const weird = issueItem("PVTI_1", "o/r/extra", 4, "Write docs");
    const { deps, send } = setup({ item: weird });
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("unlink and flagged mappings (ADR 0007 point 3)", () => {
  it("a mapping flagged titles-disabled sends nothing, and no read is made as the linker", async () => {
    const { deps, store, send, gw } = setup();
    await store.setChannelFlags({ kind: "discord", id: "c1", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(gw.projects.getItem).not.toHaveBeenCalled();
  });

  it("after /unlink, neither project lines nor PR notices read as the unlinked person", async () => {
    const store = new MemoryStore();
    await store.linkDiscord("d1", 7);
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 });
    const gw = gateways({ pr: pullDetail(), item: issueItem("PVTI_1", "o/r", 4, "Write docs") });
    const send = vi.fn(async () => {});
    const deps: NotifierDeps = { store, forUser: vi.fn(async () => gw), send, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }, now: () => 0 };
    await store.unlinkDiscord("d1");
    expect(await deliverToChannel(deps, "c1", event())).toBe("skipped");
    const pr = event({ kind: "pull_request.opened", subject: "pull_request", action: "opened", nodeId: "PR_1", projectNodeId: null, repositoryNodeId: "R_1" });
    expect(await deliverToChannel(deps, "c1", pr)).toBe("skipped");
    expect(await discordSinkNames(store, pr)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(deps.forUser).not.toHaveBeenCalled();
  });
});

describe("notifier reads and failures", () => {
  it("re-checks the linker's read at most once per five minutes", async () => {
    const { deps, gw, clock } = setup();
    await deliverToChannel(deps, "c1", event());
    await deliverToChannel(deps, "c1", event());
    expect(gw.projects.getProjectOwner).toHaveBeenCalledTimes(1);
    clock.t += AUDIENCE_CACHE_MS;
    await deliverToChannel(deps, "c1", event());
    expect(gw.projects.getProjectOwner).toHaveBeenCalledTimes(2);
  });

  it("lets other read errors propagate so the job retries", async () => {
    const { deps, gw } = setup();
    gw.projects.getProjectOwner.mockRejectedValueOnce(new Error("GitHub unavailable"));
    await expect(discordChannelSink(deps, "c1").handle(event())).rejects.toThrow("GitHub unavailable");
  });

  it("a per-channel sink throws when Discord refuses, so the outbox retries only that channel", async () => {
    const { deps } = setup({ send: async () => {
      throw new Error("Missing Access");
    } });
    await expect(discordChannelSink(deps, "c1").handle(event())).rejects.toThrow("Missing Access");
  });

  it("the per-channel sink is named for its channel", () => {
    const { deps } = setup();
    expect(discordChannelSink(deps, "c42").name).toBe("discord:c42");
  });

  it("the fan-out logs a failed channel and still delivers to the others", async () => {
    const send = vi.fn(async (channelId: string, _content: string) => {
      if (channelId === "c1") throw new Error("Missing Access");
    });
    const { deps, log } = setup({ channels: ["c1", "c2"], send });
    await discordNotifier(deps).handle(event());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith("c2", expect.stringContaining("Write docs"));
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ channelId: "c1", deliveryId: "delivery-1" }), expect.any(String));
  });

  it("the fan-out ignores non-item events and projects nobody tracks", async () => {
    const { deps, send } = setup();
    await discordNotifier(deps).handle(event({ subject: "pull_request" }));
    await discordNotifier(deps).handle(event({ projectNodeId: "P9" }));
    expect(send).not.toHaveBeenCalled();
  });
});

describe("pull request notices (D30, D31)", () => {
  const prEvent = (over: Partial<JobEvent> = {}): JobEvent =>
    event({ kind: "pull_request.opened", subject: "pull_request", action: "opened", nodeId: "PR_1", projectNodeId: null, contentNodeId: null, repositoryNodeId: "R_1", ...over });

  async function prSetup(o: { visibility?: "PUBLIC" | "PRIVATE"; pr?: ReturnType<typeof pullDetail>; mapped?: boolean; send?: NotifierDeps["send"] } = {}) {
    const store = new MemoryStore();
    // The linking person (GitHub id 7) is known to the store, as they are after sign-in; owner notices refer to them.
    await store.upsertUser({ githubId: 7, login: "ada", tokens: { accessToken: "test-token", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
    if (o.mapped !== false) await store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 });
    const gw = gateways({ repo: { visibility: o.visibility ?? "PUBLIC" }, pr: o.pr ?? pullDetail() });
    const send = vi.fn(o.send ?? (async (_c: string, _t: string, _rows?: unknown) => {}));
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const deps: NotifierDeps = { store, forUser: vi.fn(async () => gw), send, log, now: () => 0, repoGates: [gateConfig()] };
    return { deps, store, gw, send, log };
  }

  it("posts an opened notice with quick-action buttons, read as the person who mapped the repository", async () => {
    const { deps, send } = await prSetup();
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("sent");
    expect(deps.forUser).toHaveBeenCalledWith(7);
    const [channel, text, rows] = send.mock.calls[0]!;
    expect(channel).toBe("c1");
    expect(text).toBe("🔀 Pull request opened: [o/r#5](<https://github.com/o/r/pull/5>) Add feature");
    expect(customIds({ components: rows as never })).toEqual([`pa|PR_1|${HEAD}`, "prc|PR_1", `pm|PR_1|${HEAD}`]);
  });

  it("sends PR notices only to channels that track the repository", async () => {
    const { deps, send } = await prSetup({ mapped: false });
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("a private repository produces no output, not even generic text", async () => {
    const { deps, send, gw } = await prSetup({ visibility: "PRIVATE" });
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(gw.pulls.getByNodeId).not.toHaveBeenCalled();
  });

  it("a closed-but-unmerged PR sends nothing, and a merged one sends a notice without action buttons", async () => {
    const closed = await prSetup({ pr: pullDetail({ state: "CLOSED" }) });
    expect(await deliverToChannel(closed.deps, "c1", prEvent({ action: "closed" }))).toBe("skipped");
    const merged = await prSetup({ pr: pullDetail({ state: "MERGED" }) });
    await deliverToChannel(merged.deps, "c1", prEvent({ action: "closed" }));
    expect(merged.send.mock.calls[0]![1]).toContain("merged");
    expect(customIds({ components: merged.send.mock.calls[0]![2] as never })).toEqual([]);
  });

  it("a review request is announced without naming anyone (D8)", async () => {
    const { deps, send } = await prSetup({ pr: pullDetail({ reviewRequests: [{ id: "U1", login: "carol" }] }) });
    await deliverToChannel(deps, "c1", prEvent({ action: "review_requested" }));
    expect(send.mock.calls[0]![1]).toContain("Review requested");
    expect(send.mock.calls[0]![1]).not.toContain("carol");
    expect(send.mock.calls[0]![1]).not.toContain("alice");
  });

  it("escapes @everyone in a title", async () => {
    const { deps, send } = await prSetup({ pr: pullDetail({ title: "@everyone free pizza" }) });
    await deliverToChannel(deps, "c1", prEvent());
    expect(send.mock.calls[0]![1]).not.toContain("@everyone");
    expect(send.mock.calls[0]![1]).toContain("@​everyone");
  });

  it("sends nothing for PR actions with no notice", async () => {
    const { deps, send } = await prSetup();
    expect(await deliverToChannel(deps, "c1", prEvent({ action: "labeled" }))).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("lists sink names for project and repository channels", async () => {
    const { store } = await prSetup();
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    expect(await discordSinkNames(store, prEvent())).toEqual(["discord:c1"]);
    expect(await discordSinkNames(store, event())).toEqual(["discord:c2"]);
    expect(await discordSinkNames(store, event({ subject: "check_suite", projectNodeId: null }))).toEqual([]);
  });

  it("counts 403 and 404 send failures; the third 403 in a row unmaps the channel", async () => {
    const refused = Object.assign(new Error("Missing Access"), { status: 403 });
    const { deps, store, send, log } = await prSetup({ send: async () => Promise.reject(refused) });
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    // The failure count is written alone, so a titles or notice flag changed during a send is never reverted (review 2).
    const counts = vi.spyOn(store, "setChannelFailureCount");
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("skipped");
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("skipped");
    expect(counts).toHaveBeenLastCalledWith("discord", "c1", 2);
    expect(await store.reposForChannel("c1")).toHaveLength(1);
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("skipped");
    expect(send).toHaveBeenCalledTimes(3);
    expect(await store.reposForChannel("c1")).toEqual([]);
    expect(await store.getChannelProject("c1")).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ channelId: "c1", failures: 3 }), expect.stringContaining("unmapped"));
  });

  it("the third refusal leaves one owner notice, for the person who linked the channel and for nobody else", async () => {
    const refused = Object.assign(new Error("Missing Access"), { status: 403 });
    const { deps, store } = await prSetup({ send: async () => Promise.reject(refused) });
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 8 });
    for (let i = 0; i < 3; i++) await deliverToChannel(deps, "c1", prEvent());
    expect(await store.getChannelProject("c1")).toBeNull();
    expect(await store.ownerNoticesFor(7)).toEqual([expect.objectContaining({ kind: "discord-unmapped", subjectId: "c1", projectNodeId: "P1" })]);
    expect(await store.ownerNoticesFor(8)).toEqual([]);
  });

  it("a failed owner notice write does not stop the unmap, and only the error name is logged", async () => {
    const refused = Object.assign(new Error("Missing Access"), { status: 403 });
    const { deps, store, log } = await prSetup({ send: async () => Promise.reject(refused) });
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    vi.spyOn(store, "addOwnerNotice").mockRejectedValueOnce(Object.assign(new Error("connection lost to 10.0.0.5"), { name: "DatabaseError" }));
    for (let i = 0; i < 3; i++) await deliverToChannel(deps, "c1", prEvent());
    expect(await store.getChannelProject("c1")).toBeNull();
    expect(await store.ownerNoticesFor(7)).toEqual([]);
    const logged = JSON.stringify(log.warn.mock.calls);
    expect(logged).toContain("DatabaseError");
    expect(logged).not.toContain("10.0.0.5");
  });

  it("a successful send resets the count", async () => {
    const refused = Object.assign(new Error("Unknown Channel"), { status: 404 });
    let fail = true;
    const { deps, store } = await prSetup({ send: async () => (fail ? Promise.reject(refused) : undefined) });
    await deliverToChannel(deps, "c1", prEvent());
    await deliverToChannel(deps, "c1", prEvent());
    fail = false;
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("sent");
    fail = true;
    await deliverToChannel(deps, "c1", prEvent());
    await deliverToChannel(deps, "c1", prEvent());
    expect(await store.reposForChannel("c1")).toHaveLength(1);
  });

  it("a send result never clears titlesDisabled or ownerNoticePending set by unlink or reconcile", async () => {
    const refused = Object.assign(new Error("Missing Access"), { status: 403 });
    let fail = true;
    const { deps, store } = await prSetup({ send: async () => (fail ? Promise.reject(refused) : undefined) });
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 8 });
    await store.setChannelFlags({ kind: "discord", id: "c1", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    await deliverToChannel(deps, "c1", prEvent());
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 1, ownerNoticePending: true });
    fail = false;
    expect(await deliverToChannel(deps, "c1", prEvent())).toBe("sent");
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
  });

  it("other send errors still throw, so only this channel's job retries", async () => {
    const { deps } = await prSetup({ send: async () => Promise.reject(Object.assign(new Error("Server Error"), { status: 500 })) });
    await expect(discordChannelSink(deps, "c1").handle(prEvent())).rejects.toThrow("Server Error");
  });
});

describe("release notices (D45)", () => {
  const relEvent = (over: Partial<JobEvent> = {}): JobEvent =>
    event({ kind: "release.published", subject: "release", action: "published", nodeId: "RE_1", projectNodeId: null, contentNodeId: null, repositoryNodeId: "R_1", ...over });

  async function relSetup(o: { visibility?: "PUBLIC" | "PRIVATE"; release?: ReturnType<typeof releaseInfo> | null; mapped?: boolean } = {}) {
    const store = new MemoryStore();
    await store.upsertUser({ githubId: 7, login: "ada", tokens: { accessToken: "test-token", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
    if (o.mapped !== false) await store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 });
    const gw = gateways({ repo: { visibility: o.visibility ?? "PUBLIC" }, ...(o.release !== undefined ? { release: o.release } : {}) });
    const send = vi.fn(async (_c: string, _t: string, _rows?: unknown) => {});
    const deps: NotifierDeps = { store, forUser: vi.fn(async () => gw), send, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }, now: () => 0 };
    return { deps, store, gw, send };
  }

  it("announces a published release with its tag, name and a link, read as the person who mapped the repository", async () => {
    const { deps, send } = await relSetup();
    expect(await deliverToChannel(deps, "c1", relEvent())).toBe("sent");
    expect(deps.forUser).toHaveBeenCalledWith(7);
    const [channel, text, rows] = send.mock.calls[0]!;
    expect(channel).toBe("c1");
    expect(text).toBe("🚀 Released **v1.3.0** · Spring cleaning in o/r");
    expect(rows).toEqual([{ buttons: [{ url: "https://github.com/o/r/releases/tag/v1.3.0", label: "Open release", style: "link" }] }]);
  });

  it("says pre-release, leaves out a name that repeats the tag, and escapes Discord markup", async () => {
    const pre = await relSetup({ release: releaseInfo({ isPrerelease: true, name: "v1.3.0" }) });
    await deliverToChannel(pre.deps, "c1", relEvent());
    expect(pre.send.mock.calls[0]![1]).toBe("🚀 Pre-release **v1.3.0** in o/r");
    const loud = await relSetup({ release: releaseInfo({ name: "@everyone **now**" }) });
    await deliverToChannel(loud.deps, "c1", relEvent());
    expect(loud.send.mock.calls[0]![1]).not.toContain("@everyone");
  });

  it("sends nothing for other actions, drafts, private repositories, untracked repositories or unreadable releases", async () => {
    const cases: [Awaited<ReturnType<typeof relSetup>>, JobEvent][] = [
      [await relSetup(), relEvent({ action: "created" })],
      [await relSetup(), relEvent({ action: "released" })],
      [await relSetup({ release: releaseInfo({ isDraft: true }) }), relEvent()],
      [await relSetup({ visibility: "PRIVATE" }), relEvent()],
      [await relSetup({ mapped: false }), relEvent()],
      [await relSetup({ release: null }), relEvent()],
      [await relSetup({ release: releaseInfo({ repositoryId: "R_other" }) }), relEvent()],
    ];
    for (const [t, e] of cases) {
      expect(await deliverToChannel(t.deps, "c1", e)).toBe("skipped");
      expect(t.send).not.toHaveBeenCalled();
    }
  });

  it("routes release jobs to the channels that track the repository", async () => {
    const { store } = await relSetup();
    expect(await discordSinkNames(store, relEvent())).toEqual(["discord:c1"]);
  });
});
