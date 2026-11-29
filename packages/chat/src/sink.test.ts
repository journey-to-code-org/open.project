// The chat sink with a fake fetch (DESIGN.md 3.10, D9, D31, rules 3, 9 and 25). No real webhook is called.
import { randomBytes } from "node:crypto";
import { NotFoundError, type ActingGateways, type ProjectItem } from "@open-project/core";
import { MemoryStore, TokenCipher } from "@open-project/store";
import { OutboxWorker, type JobEvent, type OutboxJob, type OutboxStore } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { chatChannelId } from "./channels";
import { ChatSendError } from "./notifier";
import {
  AUDIENCE_CACHE_MS,
  chatChannelSink,
  chatMappingChecker,
  chatSink,
  chatSinkId,
  chatSinkNames,
  deliverToChatChannel,
  type ChatSinkDeps,
} from "./sink";
import { slackNotifier } from "./slack";
import { teamsNotifier } from "./teams";

const SLACK = "https://hooks.slack.com/services/T00000000/B00000000/SECRETSECRETSECRET";
const TEAMS =
  "https://contoso.webhook.office.com/webhookb2/11111111-2222-3333-4444-555555555555@66666666-7777-8888-9999-000000000000/IncomingWebhook/0123456789abcdef0123456789abcdef/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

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

function issueItem(title = "Write docs", repository = "o/r"): ProjectItem & { project: { id: string; title: string; url: string } } {
  return {
    id: "PVTI_1",
    status: { id: "S1", name: "Done" },
    assignees: [{ id: "U9", login: "the-actor" }],
    fields: [],
    content: { type: "ISSUE", id: "I_1", number: 4, title, url: `https://github.com/${repository}/issues/4`, state: "OPEN", repository },
    project: { id: "P1", title: "Board", url: "https://github.com/orgs/o/projects/1" },
  };
}

interface FakeOpts {
  item?: (ProjectItem & { project: { id: string; title: string; url: string } }) | "not-found";
  visibility?: "PUBLIC" | "PRIVATE" | "INTERNAL";
  projectReadable?: boolean;
  forUserError?: Error;
  fetchStatus?: number;
}

async function setup(opts: FakeOpts & { platform?: "slack" | "teams" } = {}) {
  const store = new MemoryStore();
  // The linking person is a known user: the store writes a notice only for one (its foreign key).
  await store.upsertUser({ githubId: 7, login: "linker-7", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  const cipher = new TokenCipher(randomBytes(32).toString("hex"));
  const platform = opts.platform ?? "slack";
  const url = platform === "slack" ? SLACK : TEAMS;
  const id = chatChannelId("P1", platform, url);
  await store.setChatChannel({ id, platform, projectNodeId: "P1", owner: "o", installationId: 99, webhookUrlSealed: cipher.seal(url), linkedBy: 7, createdAt: 1 });

  const state = { projectReadable: opts.projectReadable ?? true };
  const gw = {
    projects: {
      getProjectOwner: vi.fn(async (pid: string) => {
        if (!state.projectReadable) throw new NotFoundError(`Project ${pid}`);
        return "o";
      }),
      getItem: vi.fn(async (itemId: string) => {
        const item = opts.item ?? issueItem();
        if (item === "not-found") throw new NotFoundError(`Item ${itemId}`);
        return item;
      }),
    },
    repos: { getRepo: vi.fn(async () => ({ visibility: opts.visibility ?? "PUBLIC" })) },
  };
  const forUser = vi.fn(async (_githubId: number) => {
    if (opts.forUserError) throw opts.forUserError;
    return gw as unknown as ActingGateways;
  });
  const fetchFn = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response("ok", { status: opts.fetchStatus ?? 200 }));
  const clock = { t: 1_000_000 };
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const deps: ChatSinkDeps = {
    store,
    cipher,
    notifiers: { slack: slackNotifier, teams: teamsNotifier },
    forUser,
    now: () => clock.t,
    log,
    fetchFn: fetchFn as unknown as typeof fetch,
  };
  return { store, cipher, id, url, gw, forUser, fetchFn, clock, log, deps, state };
}

function sentBody(fetchFn: ReturnType<typeof vi.fn>): string {
  return (fetchFn.mock.calls[0]![1] as RequestInit).body as string;
}

describe("chat sink audience rule (D31)", () => {
  it("posts the title of a PUBLIC repository item, read as the linking person, without naming the actor", async () => {
    const { deps, id, fetchFn, forUser, gw } = await setup();
    expect(await deliverToChatChannel(deps, id, event())).toBe("sent");
    expect(forUser.mock.calls.every(([who]) => who === 7)).toBe(true);
    expect(gw.repos.getRepo).toHaveBeenCalledWith("o", "r");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]![0]).toBe(SLACK);
    const body = JSON.parse(sentBody(fetchFn));
    expect(body.text).toBe("Someone updated issue <https://github.com/o/r/issues/4|o/r#4>: Write docs → Done");
    expect(sentBody(fetchFn)).not.toContain("the-actor");
  });

  it("sends a Teams card for a Teams mapping", async () => {
    const { deps, id, fetchFn } = await setup({ platform: "teams" });
    expect(await deliverToChatChannel(deps, id, event())).toBe("sent");
    expect(fetchFn.mock.calls[0]![0]).toBe(TEAMS);
    const body = JSON.parse(sentBody(fetchFn));
    expect(body.attachments[0].content.body[0].inlines[0].text).toBe("Someone updated issue o/r#4: Write docs → Done");
  });

  it.each(["PRIVATE", "INTERNAL"] as const)("sends nothing at all for a %s repository", async (visibility) => {
    const { deps, id, fetchFn } = await setup({ visibility, item: issueItem("Secret acquisition plan") });
    expect(await deliverToChatChannel(deps, id, event())).toEqual({ skipped: "nothing the channel may see" });
    await chatChannelSink(deps, id).handle(event());
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("sends nothing for an item the linking person cannot read, a redacted item or a draft", async () => {
    for (const item of [
      "not-found" as const,
      { ...issueItem(), content: { type: "REDACTED" as const } },
      { ...issueItem(), content: { type: "DRAFT_ISSUE" as const, id: "DI_1", title: "Draft", body: "" } },
    ]) {
      const { deps, id, fetchFn } = await setup({ item });
      expect(await deliverToChatChannel(deps, id, event())).toHaveProperty("skipped");
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it("sends nothing and flags the mapping when the linking person can no longer read the project", async () => {
    const { deps, id, fetchFn, store, gw } = await setup({ projectReadable: false });
    expect(await deliverToChatChannel(deps, id, event())).toEqual({ skipped: "linking person cannot read the project" });
    expect(gw.projects.getItem).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await store.getChannelFlags("chat", id)).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
  });

  it("treats a linker who must sign in again as having lost access", async () => {
    const reauth = Object.assign(new Error("Sign in again"), { name: "ReauthRequired" });
    const { deps, id, fetchFn, store } = await setup({ forUserError: reauth });
    expect(await deliverToChatChannel(deps, id, event())).toHaveProperty("skipped");
    expect(fetchFn).not.toHaveBeenCalled();
    expect((await store.getChannelFlags("chat", id))!.titlesDisabled).toBe(true);
  });

  it("caches the linker's project read for five minutes", async () => {
    const { deps, id, gw, clock, state, fetchFn } = await setup();
    await deliverToChatChannel(deps, id, event());
    state.projectReadable = false;
    await deliverToChatChannel(deps, id, event());
    expect(gw.projects.getProjectOwner).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    clock.t += AUDIENCE_CACHE_MS + 1;
    expect(await deliverToChatChannel(deps, id, event())).toHaveProperty("skipped");
    expect(gw.projects.getProjectOwner).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("ignores other subjects, other projects, unannounced actions, items of another project and removed mappings", async () => {
    const { deps, id, fetchFn, store } = await setup();
    expect(await deliverToChatChannel(deps, id, event({ subject: "issue" }))).toHaveProperty("skipped");
    expect(await deliverToChatChannel(deps, id, event({ projectNodeId: "P2" }))).toHaveProperty("skipped");
    expect(await deliverToChatChannel(deps, id, event({ action: "deleted" }))).toHaveProperty("skipped");
    expect(await deliverToChatChannel(deps, id, event({ action: "reordered" }))).toHaveProperty("skipped");
    const other = await setup({ item: { ...issueItem(), project: { id: "P2", title: "x", url: "https://github.com/orgs/o/projects/2" } } });
    expect(await deliverToChatChannel(other.deps, other.id, event())).toEqual({ skipped: "item is not in the mapped project" });
    await store.deleteChatChannel(id);
    expect(await deliverToChatChannel(deps, id, event())).toEqual({ skipped: "mapping no longer exists" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(other.fetchFn).not.toHaveBeenCalled();
  });

  it("never writes to GitHub: the only gateway calls are reads", async () => {
    const { deps, id, gw } = await setup();
    await deliverToChatChannel(deps, id, event());
    expect(Object.keys(gw.projects).sort()).toEqual(["getItem", "getProjectOwner"]);
    expect(Object.keys(gw.repos)).toEqual(["getRepo"]);
  });
});

describe("chat sink failures (rule 25)", () => {
  it("is named chat:<id> and throws when the send fails", async () => {
    const { deps, id } = await setup({ fetchStatus: 500 });
    const sink = chatChannelSink(deps, id);
    expect(sink.name).toBe(`chat:${id}`);
    expect(chatSink({ ...deps, id }).name).toBe(`chat:${id}`);
    await expect(sink.handle(event())).rejects.toMatchObject({ name: "ChatSendError", status: 500 });
  });

  it("wraps another notifier's error so its message cannot carry the URL", async () => {
    const { deps, id } = await setup();
    deps.notifiers.slack = { platform: "slack", send: async (u) => Promise.reject(new Error(`boom ${u}`)) };
    const err = await deliverToChatChannel(deps, id, event()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChatSendError);
    expect((err as Error).message).not.toContain("SECRET");
  });

  it("keeps the sealed and the plain URL out of last_error and the logs through the outbox worker", async () => {
    const { deps, id, store, log } = await setup({ fetchStatus: 404 });
    const sealed = (await store.getChatChannel(id))!.webhookUrlSealed;
    await store.enqueueEvent({ deliveryId: "delivery-1", eventName: "projects_v2_item", event: event(), sinks: [`chat:${id}`], now: 0 });
    const failJob = vi.fn((jobId: string, o: { error: string; nextAttemptAt: number; dead: boolean }) => store.failJob(jobId, o));
    const outbox: OutboxStore = {
      claimJobs: (o) => store.claimJobs(o) as Promise<OutboxJob[]>,
      completeJob: (jobId) => store.completeJob(jobId),
      failJob,
    };
    const worker = new OutboxWorker({ store: outbox, sinks: [chatChannelSink(deps, id)], log, now: () => 1 });
    expect(await worker.tick()).toBe(1);
    expect(failJob).toHaveBeenCalledTimes(1);
    const recorded = failJob.mock.calls[0]![1].error;
    expect(recorded).toBe("HTTP 404");
    const everything = JSON.stringify([failJob.mock.calls, log.warn.mock.calls, log.error.mock.calls, log.info.mock.calls]);
    expect(everything).not.toContain(sealed);
    expect(everything).not.toContain(sealed.slice(3, 20));
    expect(everything).not.toContain("SECRET");
    expect(everything).not.toContain("hooks.slack.com");
  });

  it("fails with fixed text when the sealed URL cannot be opened", async () => {
    const { deps, id } = await setup();
    deps.cipher = { open: () => { throw new Error("sealed value v1:abc cannot be opened"); } };
    await expect(deliverToChatChannel(deps, id, event())).rejects.toThrow("chat webhook URL cannot be opened");
  });

  it("the fan-out form sends to every mapping of the project and logs a failure without throwing", async () => {
    const { deps, store, cipher, fetchFn, log } = await setup();
    const second = chatChannelId("P1", "teams", TEAMS);
    await store.setChatChannel({ id: second, platform: "teams", projectNodeId: "P1", owner: "o", installationId: 99, webhookUrlSealed: cipher.seal(TEAMS), linkedBy: 7, createdAt: 2 });
    fetchFn.mockImplementation(async (u: string | URL | Request) => new Response("x", { status: String(u) === TEAMS ? 500 : 200 }));
    const sink = chatSink(deps);
    expect(sink.name).toBe("chat");
    await expect(sink.handle(event())).resolves.toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.error.mock.calls)).toContain("HTTP 500");
  });
});

describe("sink names and the mapping checker", () => {
  it("names one sink per mapping of the event's project", async () => {
    const { store, id } = await setup();
    expect(await chatSinkNames(store, event())).toEqual([`chat:${id}`]);
    expect(await chatSinkNames(store, event({ projectNodeId: "P2" }))).toEqual([]);
    expect(await chatSinkNames(store, event({ subject: "issue" }))).toEqual([]);
    expect(chatSinkId(`chat:${id}`)).toBe(id);
    expect(chatSinkId("chat:../x")).toBeNull();
    expect(chatSinkId(`discord:${id}`)).toBeNull();
  });

  it("flags a mapping whose linker lost access and clears it when access returns", async () => {
    const { store, id, deps, state } = await setup({ projectReadable: false });
    const checker = chatMappingChecker(deps);
    expect(checker.kind).toBe("chat");
    await checker.check(0);
    expect(await store.getChannelFlags("chat", id)).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    state.projectReadable = true;
    await checker.check(0);
    expect(await store.getChannelFlags("chat", id)).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
  });

  it("logs a failed check and carries on", async () => {
    const { deps, log } = await setup({ forUserError: new Error("GitHub is unavailable") });
    await expect(chatMappingChecker(deps).check(0)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe("owner notices when titles go off (DESIGN.md 2.4, 3.9)", () => {
  it("tells the linker once when titles go off, and adds nothing while they stay off", async () => {
    const { deps, id, store } = await setup({ projectReadable: false });
    expect(await deliverToChatChannel(deps, id, event())).toEqual({ skipped: "linking person cannot read the project" });
    expect(await deliverToChatChannel(deps, id, event())).toEqual({ skipped: "linking person cannot read the project" });
    expect(await store.ownerNoticesFor(7)).toEqual([expect.objectContaining({ kind: "chat-titles-off", subjectId: id, projectNodeId: "P1" })]);
    expect(await store.ownerNoticesFor(8)).toEqual([]);
  });

  it("two deliveries at once for one lost-access mapping write one notice (R5-chat-sink)", async () => {
    const { deps, id, store } = await setup({ projectReadable: false });
    const results = await Promise.all([deliverToChatChannel(deps, id, event()), deliverToChatChannel(deps, id, event())]);
    expect(results).toEqual([{ skipped: "linking person cannot read the project" }, { skipped: "linking person cannot read the project" }]);
    expect(await store.ownerNoticesFor(7)).toEqual([expect.objectContaining({ kind: "chat-titles-off", subjectId: id, projectNodeId: "P1" })]);
    expect(await store.getChannelFlags("chat", id)).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
  });

  it("two reconcile checks at once for one lost-access mapping write one notice (R5-chat-sink)", async () => {
    const { store, id, deps } = await setup({ projectReadable: false });
    await Promise.all([chatMappingChecker(deps).check(1000), chatMappingChecker(deps).check(1000)]);
    expect(await store.ownerNoticesFor(7)).toEqual([expect.objectContaining({ kind: "chat-titles-off", subjectId: id })]);
  });

  it("the reconcile check writes a new notice each time access is lost after it came back", async () => {
    const { store, deps, state } = await setup({ projectReadable: false });
    const checker = chatMappingChecker(deps);
    await checker.check(1000);
    state.projectReadable = true;
    await checker.check(2000);
    state.projectReadable = false;
    await checker.check(3000);
    expect((await store.ownerNoticesFor(7)).map((n) => n.createdAt)).toEqual([3000, 1000]);
  });
});
