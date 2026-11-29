// Automation routes (DESIGN.md 5.8, WP-AUTOMATION). Uses the fake GitHub port with hand-written gateways, so a
// test that reaches an unexpected gateway method fails. Session user 7 creates rules; user 8 is someone else.
import { NotFoundError, type ActingGateways, type Project } from "@open-project/core";
import { MemoryStore, type AutomationRule } from "@open-project/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { ReauthRequired } from "../../tokens";

const PROJECT_ID = "PVT_p1";

function project(items: Project["items"] = []): Project {
  return {
    id: PROJECT_ID,
    number: 1,
    title: "Board",
    url: "u",
    closed: false,
    public: false,
    owner: "acme",
    status: { id: "F_STATUS", options: [{ id: "O_DONE", name: "Done" }] },
    fields: [
      { id: "F_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "O_TODO", name: "Todo" }, { id: "O_DONE", name: "Done" }] },
      { id: "F_NOTE", name: "Note", dataType: "TEXT" },
    ],
    items,
  };
}

const issueIn = (repository: string): Project["items"][number] => ({
  id: "PVTI_1",
  status: null,
  assignees: [],
  fields: [],
  content: { type: "ISSUE", id: "I_1", number: 1, title: "t", url: "u", state: "OPEN", repository },
});

const validBody = (p: Record<string, unknown> = {}) => ({
  projectId: PROJECT_ID,
  name: "Merged to Done",
  trigger: "pull_request.merged",
  actions: [{ type: "set_status", fieldId: "F_STATUS", optionId: "O_DONE" }],
  ...p,
});

afterEach(() => vi.unstubAllEnvs());

async function setup(
  o: { readable?: boolean; canUpdate?: boolean | undefined; items?: Project["items"]; reauth?: boolean; contentReadable?: (githubId: number, nodeId: string) => Promise<boolean> } = {},
) {
  const store = new MemoryStore();
  const feed = new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } });
  const projects: Record<string, ReturnType<typeof vi.fn>> = {
    getProjectOwner: vi.fn(async (id: string) => {
      if (o.readable === false || id !== PROJECT_ID) throw new NotFoundError(`Project ${id}`);
      return "acme";
    }),
    getProject: vi.fn(async () => project(o.items ?? [])),
    setStatus: vi.fn(async () => {}),
    setFieldValue: vi.fn(async () => {}),
  };
  // ProjectV2.viewerCanUpdate; true unless a test says the caller cannot write.
  projects.viewerCanUpdate = vi.fn(async () => o.canUpdate ?? true);
  const acting = { projects } as unknown as ActingGateways;
  const forUser = vi.fn(async (id: number) => {
    if (o.reauth) throw new ReauthRequired(id);
    return acting;
  });
  const github = createFakeGitHubPort({ forUser, contentReadable: o.contentReadable ?? (async () => true) });
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed,
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
  });
  const sessions = { 7: await store.createSession(7, 60_000), 8: await store.createSession(8, 60_000) };
  const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown, as: 7 | 8 = 7) =>
    app.inject({
      method,
      url,
      cookies: { op_sid: app.signCookie(sessions[as]) },
      ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, payload: JSON.stringify(payload ?? {}) }),
    });
  return { app, store, projects, forUser, call };
}

async function seed(store: MemoryStore, p: Partial<AutomationRule> = {}): Promise<AutomationRule> {
  const rule: AutomationRule = {
    id: "11111111-2222-3333-4444-555555555555",
    owner: "acme",
    projectNodeId: PROJECT_ID,
    name: "Merged to Done",
    enabled: true,
    definition: { trigger: "pull_request.merged", actions: [{ type: "set_status", fieldId: "F_STATUS", optionId: "O_DONE" }] },
    createdBy: 7,
    disabledReason: null,
    createdAt: 1,
    updatedAt: 1,
    ...p,
  };
  await store.saveRule(rule);
  return rule;
}

describe("POST /api/automations", () => {
  it("creates a rule as the caller and stores ids and settings only", async () => {
    const { call, store } = await setup({ canUpdate: true });
    const res = await call("POST", "/api/automations", validBody());
    expect(res.statusCode).toBe(201);
    const { id } = res.json() as { id: string };
    expect(id).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(await store.getRule(id)).toMatchObject({
      owner: "acme",
      projectNodeId: PROJECT_ID,
      name: "Merged to Done",
      enabled: true,
      createdBy: 7,
      disabledReason: null,
      definition: { trigger: "pull_request.merged", actions: [{ type: "set_status", fieldId: "F_STATUS", optionId: "O_DONE" }] },
    });
  });

  it("answers 403 when the caller cannot read the project, or cannot write it", async () => {
    expect((await (await setup({ readable: false })).call("POST", "/api/automations", validBody())).statusCode).toBe(403);
    const noWrite = await setup({ canUpdate: false });
    const res = await noWrite.call("POST", "/api/automations", validBody());
    expect(res.statusCode).toBe(403);
    expect(noWrite.projects.viewerCanUpdate).toHaveBeenCalledWith(PROJECT_ID);
    expect(await noWrite.store.rulesForProject(PROJECT_ID)).toEqual([]);
  });

  it("refuses a project with a potomac-hq item (422, gate deny-automation)", async () => {
    const { call, store } = await setup({ items: [issueIn("Potomac-Solutions/potomac-hq")] });
    const res = await call("POST", "/api/automations", validBody());
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ gate: "deny-automation" });
    expect(await store.rulesForProject(PROJECT_ID)).toEqual([]);
  });

  it("refuses a project with an item in a REPO_GATES repository that sets denyAutomation", async () => {
    vi.stubEnv(
      "REPO_GATES",
      JSON.stringify([
        {
          repository: "acme/locked",
          stagingBranch: "staging",
          mainBranch: "main",
          requiredChecks: ["ci"],
          changelogFile: null,
          versionFile: null,
          dependabotExempt: false,
          checkAppId: 15368,
          mainMergers: [],
          denyWrites: [],
          denyAutomation: true,
        },
      ]),
    );
    const locked = await setup({ items: [issueIn("acme/locked")] });
    expect((await locked.call("POST", "/api/automations", validBody())).statusCode).toBe(422);
    const open = await setup({ items: [issueIn("acme/app")] });
    expect((await open.call("POST", "/api/automations", validBody())).statusCode).toBe(201);
  });

  it("answers 400 for an unknown trigger, zero or six actions, a long name, and a missing option", async () => {
    const { call, store } = await setup();
    const six = Array.from({ length: 6 }, (_, i) => ({ type: "set_field", fieldId: `F${i}`, value: { text: "x" } }));
    for (const body of [
      validBody({ trigger: "project_item.edited" }),
      validBody({ actions: [] }),
      validBody({ actions: six }),
      validBody({ name: "x".repeat(81) }),
      validBody({ name: "   " }),
      validBody({ actions: [{ type: "set_status", fieldId: "F_STATUS" }] }),
      validBody({ actions: [{ type: "set_field", fieldId: "F_NOTE", value: { text: "a", number: 1 } }] }),
      validBody({ actions: [{ type: "set_status", fieldId: "F_STATUS", optionId: "O_DONE", value: { text: "a" } }] }),
    ]) {
      const res = await call("POST", "/api/automations", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await store.rulesForProject(PROJECT_ID)).toEqual([]);
  });

  it("answers 400 when a field or option is not in the project", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/automations", validBody({ actions: [{ type: "set_status", fieldId: "F_OTHER", optionId: "O_DONE" }] }))).statusCode).toBe(400);
    expect((await call("POST", "/api/automations", validBody({ actions: [{ type: "set_status", fieldId: "F_STATUS", optionId: "O_ELSEWHERE" }] }))).statusCode).toBe(400);
    expect((await call("POST", "/api/automations", validBody({ actions: [{ type: "set_field", fieldId: "F_NOTE", value: { text: "shipped" } }] }))).statusCode).toBe(201);
  });

  it("answers 401 with reauth when the caller's token is gone", async () => {
    const res = await (await setup({ reauth: true })).call("POST", "/api/automations", validBody());
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ reauth: true });
  });
});

describe("GET /api/automations", () => {
  it("lists the project's rules for anyone who can read it, marking the caller's own", async () => {
    const { call, store } = await setup();
    await seed(store);
    const mine = await call("GET", `/api/automations?projectId=${PROJECT_ID}`);
    expect(mine.statusCode).toBe(200);
    expect(mine.json()).toEqual([
      expect.objectContaining({ id: "11111111-2222-3333-4444-555555555555", trigger: "pull_request.merged", enabled: true, createdByViewer: true }),
    ]);
    expect(JSON.stringify(mine.json())).not.toContain("createdBy\":7");
    const theirs = await call("GET", `/api/automations?projectId=${PROJECT_ID}`, undefined, 8);
    expect((theirs.json() as { createdByViewer: boolean }[])[0]?.createdByViewer).toBe(false);
  });

  it("answers 404 when the caller cannot read the project, and 400 without a project id", async () => {
    const { call, store } = await setup({ readable: false });
    await seed(store);
    expect((await call("GET", `/api/automations?projectId=${PROJECT_ID}`)).statusCode).toBe(404);
    expect((await call("GET", "/api/automations")).statusCode).toBe(400);
  });
});

describe("PATCH and DELETE /api/automations/:id", () => {
  const url = "/api/automations/11111111-2222-3333-4444-555555555555";

  it("lets the creator rename, disable and re-enable a rule; re-enabling clears the pause reason", async () => {
    const { call, store } = await setup();
    await seed(store, { enabled: false, disabledReason: "The creator's GitHub sign-in expired." });
    expect((await call("PATCH", url, { name: "  Renamed  " })).statusCode).toBe(204);
    expect((await store.getRule("11111111-2222-3333-4444-555555555555"))?.name).toBe("Renamed");
    expect((await call("PATCH", url, { enabled: true })).statusCode).toBe(204);
    expect(await store.getRule("11111111-2222-3333-4444-555555555555")).toMatchObject({ enabled: true, disabledReason: null });
    expect((await call("PATCH", url, { enabled: false })).statusCode).toBe(204);
    expect((await store.getRule("11111111-2222-3333-4444-555555555555"))?.enabled).toBe(false);
  });

  it("answers 403 for a non-creator on update and delete, and changes nothing", async () => {
    const { call, store } = await setup();
    const before = await seed(store, { enabled: false, disabledReason: "paused" });
    expect((await call("PATCH", url, { enabled: true }, 8)).statusCode).toBe(403);
    expect((await call("DELETE", url, undefined, 8)).statusCode).toBe(403);
    expect(await store.getRule(before.id)).toEqual(before);
  });

  it("lets the creator delete; unknown ids are 404; bad bodies and ids are 400", async () => {
    const { call, store } = await setup();
    await seed(store);
    expect((await call("PATCH", url, {})).statusCode).toBe(400);
    expect((await call("PATCH", url, { enabled: "yes please" })).statusCode).toBe(400);
    expect((await call("PATCH", "/api/automations/short", { enabled: true })).statusCode).toBe(400);
    expect((await call("DELETE", url)).statusCode).toBe(204);
    expect(await store.getRule("11111111-2222-3333-4444-555555555555")).toBeNull();
    expect((await call("DELETE", url)).statusCode).toBe(404);
    expect((await call("PATCH", url, { enabled: true })).statusCode).toBe(404);
  });
});

describe("GET /api/automations/:id/runs", () => {
  const url = "/api/automations/11111111-2222-3333-4444-555555555555/runs";

  it("returns the newest runs, limited, with sanitised error text", async () => {
    const { call, store } = await setup();
    const rule = await seed(store);
    await store.recordRun({ ruleId: rule.id, deliveryId: "d1", nodeId: "PR_1", status: "ok", error: null, now: 10 });
    await store.recordRun({ ruleId: rule.id, deliveryId: "d2", nodeId: "PR_2", status: "failed", error: "token ghp_abcdefghijklmnop leaked", now: 20 });
    const res = await call("GET", url, undefined, 8);
    expect(res.statusCode).toBe(200);
    const runs = res.json() as { status: string; error: string | null }[];
    expect(runs.map((r) => r.status)).toEqual(["failed", "ok"]);
    expect(runs[0]?.error).not.toContain("ghp_");
    expect(((await call("GET", `${url}?limit=1`)).json() as unknown[]).length).toBe(1);
    expect((await call("GET", `${url}?limit=51`)).statusCode).toBe(400);
  });

  it("leaves out runs whose issue or pull request the caller cannot read", async () => {
    const contentReadable = vi.fn(async (_id: number, nodeId: string) => nodeId !== "PR_private");
    const { call, store } = await setup({ contentReadable });
    const rule = await seed(store);
    await store.recordRun({ ruleId: rule.id, deliveryId: "d1", nodeId: "PR_public", status: "ok", error: null, now: 10 });
    await store.recordRun({ ruleId: rule.id, deliveryId: "d2", nodeId: "PR_private", status: "ok", error: null, now: 20 });
    const res = await call("GET", url, undefined, 8);
    expect(res.statusCode).toBe(200);
    const runs = res.json() as { nodeId: string; deliveryId: string }[];
    expect(runs.map((r) => r.nodeId)).toEqual(["PR_public"]);
    expect(JSON.stringify(runs)).not.toContain("d2");
    expect(contentReadable).toHaveBeenCalledWith(8, "PR_private");
  });

  it("answers 404 when the caller cannot read the project or the rule does not exist", async () => {
    const unreadable = await setup({ readable: false });
    await seed(unreadable.store);
    expect((await unreadable.call("GET", url)).statusCode).toBe(404);
    const empty = await setup();
    expect((await empty.call("GET", url)).statusCode).toBe(404);
  });
});
