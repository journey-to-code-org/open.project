// The generic bridge end to end: the real adapter, a fake fetch and fake GitHub gateways. Nothing touches the network.
import { createHmac } from "node:crypto";
import type { ActingGateways, RepoInfo } from "@open-project/core";
import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { handleCreated } from "../create";
import { receiveTrackerWebhook } from "../intake";
import { trackerLinkId } from "../link";
import { routeKeyOf } from "../routes";
import { createTracker } from "../runtime";
import { deliverToTracker } from "../sink";
import { TrackerError, type TrackerAdapter, type TrackerDeps, type TrackerLink, type TrackerRoute } from "../types";
import { createBridgeAdapter } from "./index";
import { parseBridgeWebhook } from "./webhook";

const NOW = 1_800_000_000_000;
const SECRET = "bridge-secret-value";
const OUT_URL = "https://hooks.example.com/open-project";
const TOOL_URL = "https://tool.example.com/t/7";
const ISSUE_URL = "https://github.com/acme/widgets/issues/7";
const LINK_ID = trackerLinkId("bridge", "bridge-7");

/** The ticket as the tool sends it in a webhook. */
const TICKET = {
  id: "bridge-7",
  key: "OPS-7",
  url: TOOL_URL,
  project: "ops",
  summary: "Fix login",
  description: "Steps to reproduce.",
  creator: { id: "acc-1", name: "Ada" },
};

const ENVELOPE = { event: "ticket.created", eventId: "evt-1", actor: { id: "acc-1", name: "Ada" }, ticket: TICKET };

/** A webhook body: the envelope with root fields and ticket fields replaced. An undefined field is left out. */
function payload(root: Record<string, unknown> = {}, ticket: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...ENVELOPE, ...root, ticket: { ...TICKET, ...ticket } });
}

/** The signature header for one body, signed with the secret. */
function signed(raw: string, secret = SECRET): Record<string, string> {
  return { "x-open-project-signature": `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}` };
}

/** A fetch that records every outbound request and answers with the status given. */
function outbound(status = 200) {
  const sent: { headers: Record<string, string>; body: string }[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push({ headers: init?.headers as Record<string, string>, body: String(init?.body) });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { fetchFn, sent, messages: () => sent.map((s) => JSON.parse(s.body) as Record<string, unknown>) };
}

function bridgeWith(fetchFn: typeof fetch): TrackerAdapter {
  return createBridgeAdapter({ secret: SECRET, outboundUrl: OUT_URL }, fetchFn);
}

function gateways(parts: { repos?: object; issues?: object; projects?: object }): ActingGateways {
  return createFakeGateways({ repos: parts.repos as never, issues: parts.issues as never, projects: parts.projects as never });
}

function bridgeRoute(over: Partial<TrackerRoute> = {}): TrackerRoute {
  return {
    provider: "bridge",
    project: "OPS",
    kind: "issue",
    repository: "acme/widgets",
    githubProject: null,
    initialStatus: null,
    discussionCategory: null,
    requireLabel: null,
    issueTypes: null,
    allowPublic: false,
    syncStatus: false,
    syncComments: false,
    ...over,
  };
}

function depsFor(
  store: MemoryStore,
  adapter: TrackerAdapter,
  o: { gw?: ActingGateways; routes?: TrackerRoute[]; reauth?: boolean } = {},
): TrackerDeps {
  return {
    store,
    adapters: { bridge: adapter },
    routes: o.routes ?? [bridgeRoute()],
    repoGates: [],
    publicUrl: "https://ops.example.com",
    now: () => NOW,
    linking: { bridge: "code" },
    forUser: async () => {
      if (o.reauth) throw Object.assign(new Error("expired"), { name: "ReauthRequired" });
      return o.gw ?? createFakeGateways();
    },
  };
}

/** A GitHub user the store knows. Links and tracker accounts reference one, and the store refuses any other (R5-fk-tests). */
async function addUser(store: MemoryStore, githubId: number): Promise<void> {
  await store.upsertUser({
    githubId,
    login: `user-${githubId}`,
    tokens: { accessToken: "ghu_test", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
}

/** A store in which the bridge account acc-1 is linked to GitHub user 42. */
async function linkedBridge(): Promise<MemoryStore> {
  const store = new MemoryStore(() => NOW);
  await addUser(store, 42);
  await store.setTrackerAccount({ provider: "bridge", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
  return store;
}

function bridgeLink(over: Partial<TrackerLink> = {}): TrackerLink {
  return {
    id: LINK_ID,
    provider: "bridge",
    externalId: "bridge-7",
    externalKey: "OPS-7",
    externalUrl: TOOL_URL,
    githubKind: "issue",
    owner: "acme",
    repository: "acme/widgets",
    contentNodeId: "I_1",
    itemNodeId: null,
    projectNodeId: null,
    syncStatus: false,
    createdBy: 42,
    createdAt: NOW,
    allowPublic: false,
    routeKey: routeKeyOf(bridgeRoute()),
    ...over,
  };
}

function job(over: Partial<JobEvent> = {}): JobEvent {
  return {
    deliveryId: "d-1",
    kind: "issue.closed",
    subject: "issue",
    action: "closed",
    installationId: null,
    owner: "acme",
    nodeId: "I_1",
    projectNodeId: null,
    contentNodeId: "I_1",
    repositoryNodeId: "R_1",
    headSha: null,
    ...over,
  };
}

function boardJob(): JobEvent {
  return job({ subject: "project_item", kind: "projects_v2_item.edited", action: "edited", nodeId: "PVTI_1", contentNodeId: null });
}

const REPO: RepoInfo = {
  id: "R_1",
  owner: "acme",
  name: "widgets",
  nameWithOwner: "acme/widgets",
  visibility: "PRIVATE",
  defaultBranch: "main",
  archived: false,
  viewerPermission: "WRITE",
  hasDiscussionsEnabled: true,
  hasIssuesEnabled: true,
};

const CREATED_ISSUE = {
  id: "I_1",
  number: 7,
  title: "Fix login",
  state: "OPEN",
  url: ISSUE_URL,
  labels: [],
  milestone: null,
  assignees: [],
  updatedAt: "2026-11-01T00:00:00Z",
  closedAt: null,
};

const STATUS_FIELD = {
  id: "F_status",
  name: "Status",
  dataType: "SINGLE_SELECT",
  options: [
    { id: "O_todo", name: "Todo" },
    { id: "O_doing", name: "In progress" },
    { id: "O_done", name: "Done" },
  ],
};

describe("bridge: inbound webhooks (B-b)", () => {
  it("refuses a bad signature before any handler runs", async () => {
    const store = await linkedBridge();
    const enqueue = vi.spyOn(store, "enqueueEvent");
    const createIssue = vi.fn();
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: createIssue } });
    const raw = payload();

    const result = await receiveTrackerWebhook(depsFor(store, bridgeWith(outbound().fetchFn), { gw }), "bridge", { "x-open-project-signature": "sha256=00" }, raw);

    expect(result).toBe("unauthorized");
    expect(createIssue).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await store.getTrackerLinkForExternal("bridge", "bridge-7")).toBeNull();
  });

  it("creates the item for a linked creator from the webhook's copy, and writes no outbox row", async () => {
    const out = outbound();
    const store = await linkedBridge();
    const enqueue = vi.spyOn(store, "enqueueEvent");
    const createIssue = vi.fn(async (_repoId: string, _input: unknown) => CREATED_ISSUE);
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: createIssue } });
    const raw = payload();

    const result = await receiveTrackerWebhook(depsFor(store, bridgeWith(out.fetchFn), { gw }), "bridge", signed(raw), raw);

    expect(result).toBe("processed");
    expect(createIssue).toHaveBeenCalledWith("R_1", { title: "Fix login", body: `Created from OPS-7: ${TOOL_URL}\n\nSteps to reproduce.` });
    // The bridge's ticket is never stored (D-privacy-bridge), so its link keeps no URL. The tool's URL is only in the
    // issue body that GitHub receives.
    expect(await store.getTrackerLinkForExternal("bridge", "bridge-7")).toMatchObject({
      externalKey: "OPS-7",
      externalUrl: "",
      githubKind: "issue",
      createdBy: 42,
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(out.messages()).toEqual([
      { event: "ticket.link", ticket: { id: "bridge-7" }, url: ISSUE_URL, title: "GitHub issue #7" },
      { event: "ticket.comment", ticket: { id: "bridge-7" }, text: `Created on GitHub: ${ISSUE_URL}` },
    ]);
    expect(JSON.stringify(out.messages())).not.toMatch(/Fix login|Steps to reproduce/);
  });

  it("a second send of the same created ticket finds the link and creates nothing", async () => {
    const store = await linkedBridge();
    const createIssue = vi.fn(async (_repoId: string, _input: unknown) => CREATED_ISSUE);
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: createIssue } });
    const deps = depsFor(store, bridgeWith(outbound().fetchFn), { gw });
    const raw = payload();

    expect(await receiveTrackerWebhook(deps, "bridge", signed(raw), raw)).toBe("processed");
    expect(await receiveTrackerWebhook(deps, "bridge", signed(raw), raw)).toBe("processed");

    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("a created webhook whose actor is not the creator is handled as nothing to do", async () => {
    const out = outbound();
    const store = await linkedBridge();
    const createIssue = vi.fn();
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: createIssue } });
    const raw = payload({ actor: { id: "acc-2" } });

    expect(await receiveTrackerWebhook(depsFor(store, bridgeWith(out.fetchFn), { gw }), "bridge", signed(raw), raw)).toBe("processed");

    expect(createIssue).not.toHaveBeenCalled();
    expect(out.sent).toEqual([]);
  });

  it("a status webhook sets the board option for a linked actor and records the category on the link", async () => {
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink({ syncStatus: true, itemNodeId: "PVTI_1", projectNodeId: "P_1" }));
    const enqueue = vi.spyOn(store, "enqueueEvent");
    const setStatus = vi.fn(async (_project: string, _item: string, _field: string, _option: string) => undefined);
    const gw = gateways({
      repos: { getRepo: async () => REPO },
      projects: {
        getProjectFields: async () => [STATUS_FIELD],
        getItem: async () => ({ id: "PVTI_1", status: { id: "O_todo", name: "Todo" }, content: { type: "REDACTED" }, project: { id: "P_1" } }),
        isPublic: async () => false,
        setStatus,
      },
    });
    const raw = payload({ event: "ticket.status_changed" }, { category: "done", status: "Done" });

    expect(await receiveTrackerWebhook(depsFor(store, bridgeWith(outbound().fetchFn), { gw }), "bridge", signed(raw), raw)).toBe("processed");

    expect(setStatus).toHaveBeenCalledWith("P_1", "PVTI_1", "F_status", "O_done");
    expect((await store.getTrackerLink(LINK_ID))?.lastCategory).toBe("done");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("the status just written is not sent back to the tool", async () => {
    const out = outbound();
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink({ syncStatus: true, itemNodeId: "PVTI_1", projectNodeId: "P_1", lastCategory: "done" }));
    const gw = gateways({
      projects: {
        getItem: async () => ({ id: "PVTI_1", status: { id: "O_done", name: "Done" }, content: { type: "DRAFT_ISSUE" }, project: { id: "P_1" } }),
      },
    });

    expect(await deliverToTracker(depsFor(store, bridgeWith(out.fetchFn), { gw }), LINK_ID, boardJob())).toEqual({
      skipped: "already in that category",
    });
    expect(out.sent).toEqual([]);
  });

  it("an unknown event name with a valid body is ignored, with no write", async () => {
    const store = await linkedBridge();
    const createIssue = vi.fn();
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: createIssue } });
    const raw = payload({ event: "ticket.updated" });

    expect(await receiveTrackerWebhook(depsFor(store, bridgeWith(outbound().fetchFn), { gw }), "bridge", signed(raw), raw)).toBe("ignored");
    expect(createIssue).not.toHaveBeenCalled();
  });

  it("a body that fails validation is invalid, before any handler runs", async () => {
    const store = await linkedBridge();
    const createIssue = vi.fn();
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: createIssue } });
    const raw = payload({}, { summary: "x".repeat(1001) });

    expect(await receiveTrackerWebhook(depsFor(store, bridgeWith(outbound().fetchFn), { gw }), "bridge", signed(raw), raw)).toBe("invalid");
    expect(createIssue).not.toHaveBeenCalled();
  });

  it("an error from the handler propagates, so the route can answer 503 and the sender sends again", async () => {
    const store = await linkedBridge();
    const gw = gateways({
      repos: { getRepo: async () => REPO },
      issues: { create: async () => Promise.reject(new Error("GitHub down")) },
    });
    const raw = payload();

    await expect(receiveTrackerWebhook(depsFor(store, bridgeWith(outbound().fetchFn), { gw }), "bridge", signed(raw), raw)).rejects.toThrow(
      "GitHub down",
    );
  });

  it("answers unconfigured when no bridge adapter is set", async () => {
    const store = await linkedBridge();
    const raw = payload();
    const deps = { ...depsFor(store, bridgeWith(outbound().fetchFn)), adapters: {} };

    expect(await receiveTrackerWebhook(deps, "bridge", signed(raw), raw)).toBe("unconfigured");
  });

  it("the runtime lists the bridge and receives through the same synchronous path", async () => {
    const out = outbound();
    const store = await linkedBridge();
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: async () => CREATED_ISSUE } });
    const runtime = createTracker(depsFor(store, bridgeWith(out.fetchFn), { gw }));
    const raw = payload();

    expect(runtime.providers).toEqual(["bridge"]);
    expect(await runtime.receive("bridge", signed(raw), raw)).toBe("processed");
    expect(await store.getTrackerLinkForExternal("bridge", "bridge-7")).not.toBeNull();
  });
});

describe("bridge: the unlinked creator (B-c)", () => {
  it("gets the resend comment, and no pending row is written for the bridge", async () => {
    const out = outbound();
    const store = new MemoryStore(() => NOW);
    const raw = payload();

    expect(await receiveTrackerWebhook(depsFor(store, bridgeWith(out.fetchFn)), "bridge", signed(raw), raw)).toBe("processed");

    expect(await store.listTrackerPending("bridge", "acc-1")).toEqual([]);
    expect(out.messages()).toHaveLength(1);
    const [comment] = out.messages();
    expect(comment).toMatchObject({ event: "ticket.comment", ticket: { id: "bridge-7" } });
    expect(String(comment?.text)).toContain("Once you are linked, send this ticket again from the tool so it can be created on GitHub.");
    expect(JSON.stringify(out.messages())).not.toMatch(/Fix login|Steps to reproduce/);
  });
});

describe("bridge: the outbound sink (B-d, B-f)", () => {
  /** Delivers one issue event for a link that last sent `lastCategory`, with the issue in `state`. */
  async function deliverIssue(
    out: ReturnType<typeof outbound>,
    lastCategory: "todo" | "in_progress" | "done" | null,
    state: "OPEN" | "CLOSED",
    title = "Fix login",
    event: JobEvent = job(),
  ) {
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink({ lastCategory }));
    const gw = gateways({ issues: { getByNodeId: async () => ({ number: 7, url: ISSUE_URL, state, title }) } });
    return deliverToTracker(depsFor(store, bridgeWith(out.fetchFn), { gw }), LINK_ID, event);
  }

  it("sends one category, sends nothing for the same category, and sends again when it changes", async () => {
    const out = outbound();
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink());
    let state: "OPEN" | "CLOSED" = "OPEN";
    const gw = gateways({ issues: { getByNodeId: async () => ({ number: 7, url: ISSUE_URL, state, title: "Fix login" }) } });
    const deps = depsFor(store, bridgeWith(out.fetchFn), { gw });

    // An open issue with no board status is not todo, so an opened issue sends nothing (D-status, C-status).
    expect(await deliverToTracker(deps, LINK_ID, job({ kind: "issues.opened", action: "opened" }))).toEqual({ skipped: "no status to follow" });
    state = "CLOSED";
    expect(await deliverToTracker(deps, LINK_ID, job())).toBe("sent");
    expect(await deliverToTracker(deps, LINK_ID, job({ kind: "issues.edited", action: "edited" }))).toEqual({
      skipped: "already in that category",
    });
    state = "OPEN";
    expect(await deliverToTracker(deps, LINK_ID, job({ kind: "issues.reopened", action: "reopened" }))).toBe("sent");

    expect(out.messages()).toEqual([
      { event: "ticket.category", ticket: { id: "bridge-7" }, category: "done", reason: "closed", github: { kind: "issue", number: 7, url: ISSUE_URL } },
      { event: "ticket.comment", ticket: { id: "bridge-7" }, text: `GitHub issue #7 was closed: ${ISSUE_URL}` },
      { event: "ticket.category", ticket: { id: "bridge-7" }, category: "todo", reason: "reopened", github: { kind: "issue", number: 7, url: ISSUE_URL } },
      { event: "ticket.comment", ticket: { id: "bridge-7" }, text: `GitHub issue #7 was reopened: ${ISSUE_URL}` },
    ]);
    expect((await store.getTrackerLink(LINK_ID))?.lastCategory).toBe("todo");
  });

  it("a closed issue sends reason closed and a comment with the URL, and never the title", async () => {
    const out = outbound();

    expect(await deliverIssue(out, "in_progress", "CLOSED", "Secret launch plan")).toBe("sent");

    expect(out.messages()).toEqual([
      { event: "ticket.category", ticket: { id: "bridge-7" }, category: "done", reason: "closed", github: { kind: "issue", number: 7, url: ISSUE_URL } },
      { event: "ticket.comment", ticket: { id: "bridge-7" }, text: `GitHub issue #7 was closed: ${ISSUE_URL}` },
    ]);
    expect(JSON.stringify(out.messages())).not.toContain("Secret launch plan");
  });

  it("R5-reason: a board move off done with the edited action sends the status reason, not reopened, and no comment", async () => {
    const out = outbound();
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink({ lastCategory: "done", itemNodeId: "PVTI_1", projectNodeId: "P_1" }));
    const gw = gateways({
      projects: {
        getItem: async () => ({
          id: "PVTI_1",
          status: { id: "O_todo", name: "Todo" },
          content: { type: "ISSUE", number: 7, url: ISSUE_URL, state: "OPEN" },
          assignees: [],
          fields: [],
          project: { id: "P_1", title: "Board", url: "https://github.com/orgs/acme/projects/3" },
        }),
      },
    });

    expect(await deliverToTracker(depsFor(store, bridgeWith(out.fetchFn), { gw }), LINK_ID, job({ kind: "issues.edited", action: "edited" }))).toBe(
      "sent",
    );

    expect(out.messages()).toEqual([
      { event: "ticket.category", ticket: { id: "bridge-7" }, category: "todo", reason: "status", github: { kind: "issue", number: 7, url: ISSUE_URL } },
    ]);
  });

  it("a reopened issue sends reason reopened and a reopened comment", async () => {
    const out = outbound();

    expect(await deliverIssue(out, "done", "OPEN", "Fix login", job({ kind: "issues.reopened", action: "reopened" }))).toBe("sent");

    expect(out.messages()).toEqual([
      { event: "ticket.category", ticket: { id: "bridge-7" }, category: "todo", reason: "reopened", github: { kind: "issue", number: 7, url: ISSUE_URL } },
      { event: "ticket.comment", ticket: { id: "bridge-7" }, text: `GitHub issue #7 was reopened: ${ISSUE_URL}` },
    ]);
  });

  it("a draft sends its category with no number or URL, and no comment", async () => {
    const out = outbound();
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink({ githubKind: "draft",contentNodeId: "DI_1", itemNodeId: "PVTI_1", projectNodeId: "P_1", repository: null }));
    const gw = gateways({
      projects: {
        getItem: async () => ({
          id: "PVTI_1",
          status: { id: "O_done", name: "Done" },
          content: { type: "DRAFT_ISSUE", id: "DI_1" },
          project: { id: "P_1" },
        }),
      },
    });

    expect(await deliverToTracker(depsFor(store, bridgeWith(out.fetchFn), { gw }), LINK_ID, boardJob())).toBe("sent");

    expect(out.messages()).toEqual([
      { event: "ticket.category", ticket: { id: "bridge-7" }, category: "done", reason: "status", github: { kind: "draft", number: null, url: null } },
    ]);
  });

  it("an outbound 500 throws a TrackerError with that status, and the link keeps its last category", async () => {
    const out = outbound(500);
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink({ lastCategory: "in_progress" }));
    const gw = gateways({ issues: { getByNodeId: async () => ({ number: 7, url: ISSUE_URL, state: "CLOSED", title: "Fix login" }) } });

    const failed: unknown = await deliverToTracker(depsFor(store, bridgeWith(out.fetchFn), { gw }), LINK_ID, job()).catch((err: unknown) => err);

    expect(failed).toBeInstanceOf(TrackerError);
    expect(failed).toMatchObject({ status: 500 });
    // The category is recorded only after the send succeeds, so the retry sends it again.
    expect((await store.getTrackerLink(LINK_ID))?.lastCategory).toBe("in_progress");
  });

  it("the outbound messages never carry a title, a description or a person's name", async () => {
    const out = outbound();
    const store = await linkedBridge();
    await store.createTrackerLink(bridgeLink());
    const gw = gateways({
      issues: { getByNodeId: async () => ({ number: 7, url: ISSUE_URL, state: "CLOSED", title: "Fix login" }) },
    });

    await deliverToTracker(depsFor(store, bridgeWith(out.fetchFn), { gw }), LINK_ID, job());

    const text = JSON.stringify(out.messages());
    expect(text).not.toMatch(/Fix login|Steps to reproduce|Ada/);
    expect(out.sent.every((s) => /^sha256=[0-9a-f]{64}$/.test(s.headers["x-open-project-signature"] ?? ""))).toBe(true);
  });
});

describe("bridge: what creation came to (the outcome for logs)", () => {
  function createdEvent(actor = "acc-1") {
    const parsed = parseBridgeWebhook(payload({ actor: { id: actor } }));
    if (parsed.kind !== "event") throw new Error("expected an event");
    return parsed.event;
  }

  it("answers created, pending, refused and ignored by what happened", async () => {
    const adapter = bridgeWith(outbound().fetchFn);
    const createIssue = vi.fn(async (_repoId: string, _input: unknown) => CREATED_ISSUE);
    const gw = gateways({ repos: { getRepo: async () => REPO }, issues: { create: createIssue } });
    const first = createdEvent();

    expect(await handleCreated(depsFor(await linkedBridge(), adapter, { gw }), adapter, first, first.ticket)).toBe("created");
    expect(await handleCreated(depsFor(new MemoryStore(() => NOW), adapter, { gw }), adapter, first, first.ticket)).toBe("pending");
    expect(await handleCreated(depsFor(await linkedBridge(), adapter, { gw, reauth: true }), adapter, first, first.ticket)).toBe("refused");
    const other = createdEvent("acc-2");
    expect(await handleCreated(depsFor(await linkedBridge(), adapter, { gw }), adapter, other, other.ticket)).toBe("ignored");
    expect(createIssue).toHaveBeenCalledTimes(1);
  });
});
