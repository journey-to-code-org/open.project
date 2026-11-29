import { GraphQLRequestError, type FieldValue, type Project, type ProjectItem } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { analyticsFor, isRealDate } from "./planning";

const ITER = "PVTIF_iter";
const EST = "PVTF_est";
const TEXT = "PVTF_text";

function value(fieldId: string, dataType: string, v: string | number | null): FieldValue {
  return { fieldId, name: fieldId, dataType, value: v, display: v === null ? "" : String(v) };
}

function item(id: string, o: Partial<ProjectItem> & { iteration?: string; estimate?: number } = {}): ProjectItem {
  const fields: FieldValue[] = [];
  if (o.iteration !== undefined) fields.push(value(ITER, "ITERATION", o.iteration));
  if (o.estimate !== undefined) fields.push(value(EST, "NUMBER", o.estimate));
  return {
    id,
    status: o.status ?? null,
    content: o.content ?? { type: "DRAFT_ISSUE", id: `DI_${id}`, title: id, body: "" },
    assignees: [],
    fields,
    ...(o.createdAt ? { createdAt: o.createdAt } : {}),
    ...(o.isArchived !== undefined ? { isArchived: o.isArchived } : {}),
  };
}

const issue = (id: string, state: string, closedAt: string | null) =>
  ({ type: "ISSUE", id, number: 1, title: id, url: "u", state, repository: "o/r", closedAt }) as const;
const pull = (id: string, state: string, mergedAt: string | null, closedAt: string | null = mergedAt) =>
  ({ type: "PULL_REQUEST", id, number: 2, title: id, url: "u", state, repository: "o/r", closedAt, mergedAt }) as const;

const todo = { id: "opt-todo", name: "Todo" };
const done = { id: "opt-done", name: "Done" };

function project(items: ProjectItem[]): Project {
  return {
    id: "PVT_1",
    number: 1,
    title: "Board",
    url: "https://github.com/orgs/o/projects/1",
    closed: false,
    public: false,
    owner: "o",
    status: { id: "PVTSSF_status", options: [todo, done] },
    fields: [
      {
        id: ITER,
        name: "Sprint",
        dataType: "ITERATION",
        iterations: [
          { id: "it-2", title: "Iteration 2", startDate: "2026-01-19", duration: 14 },
          { id: "it-1", title: "Iteration 1", startDate: "2026-01-05", duration: 14 },
        ],
      },
      { id: EST, name: "Estimate", dataType: "NUMBER" },
      { id: TEXT, name: "Notes", dataType: "TEXT" },
    ],
    items,
  };
}

async function start(gateways: { getProject?: unknown; createField?: unknown } = {}) {
  const store = new MemoryStore();
  const projects = {
    getProject: gateways.getProject ?? vi.fn(async () => project([])),
    createField: gateways.createField ?? vi.fn(async () => ({ id: "PVTIF_new", name: "Sprint", dataType: "ITERATION", iterations: [] })),
  };
  const forUser = vi.fn(async () => ({ projects }) as never);
  const github = createFakeGitHubPort({ forUser });
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => true, contentReadable: async () => true, projectReadable: async () => true } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
  });
  const sid = await store.createSession(7, 60_000);
  const cookie = `op_sid=${encodeURIComponent(app.signCookie(sid))}`;
  return { app, cookie, projects: projects as { getProject: ReturnType<typeof vi.fn>; createField: ReturnType<typeof vi.fn> }, forUser };
}

const good = { name: "Sprint", startDate: "2026-01-05", durationDays: 14, count: 6 };

describe("POST /api/projects/:id/iteration-fields", () => {
  async function post(body: unknown, gateways: { createField?: unknown } = {}) {
    const ctx = await start(gateways);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/projects/PVT_1/iteration-fields",
      headers: { cookie: ctx.cookie, "content-type": "application/json" },
      payload: JSON.stringify(body),
    });
    return { res, ...ctx };
  }

  it("creates an ITERATION field as the signed-in user and lets the gateway build the iterations", async () => {
    const { res, projects, forUser } = await post({ ...good, name: "  Sprint  " });
    expect(res.statusCode).toBe(201);
    expect(forUser).toHaveBeenCalledWith(7);
    expect(projects.createField).toHaveBeenCalledWith("PVT_1", { name: "Sprint", dataType: "ITERATION", startDate: "2026-01-05", durationDays: 14, count: 6 });
    expect(res.json().id).toBe("PVTIF_new");
  });

  it("refuses an anonymous caller", async () => {
    const { app, projects } = await start();
    const res = await app.inject({ method: "POST", url: "/api/projects/PVT_1/iteration-fields", headers: { "content-type": "application/json" }, payload: JSON.stringify(good) });
    expect(res.statusCode).toBe(401);
    expect(projects.createField).not.toHaveBeenCalled();
  });

  it.each([1, 50])("accepts count %i", async (count) => {
    const { res } = await post({ ...good, count });
    expect(res.statusCode).toBe(201);
  });

  it.each([0, -1, 51, 52, 53, 2.5])("refuses count %s with 400 and no GitHub call", async (count) => {
    const { res, projects } = await post({ ...good, count });
    expect(res.statusCode).toBe(400);
    expect(projects.createField).not.toHaveBeenCalled();
  });

  it.each([1, 90])("accepts durationDays %i", async (durationDays) => {
    const { res } = await post({ ...good, durationDays });
    expect(res.statusCode).toBe(201);
  });

  it.each([0, 91, 365, 1.5])("refuses durationDays %s with 400 and no GitHub call", async (durationDays) => {
    const { res, projects } = await post({ ...good, durationDays });
    expect(res.statusCode).toBe(400);
    expect(projects.createField).not.toHaveBeenCalled();
  });

  it.each(["2026-1-05", "2026/01/05", "05-01-2026", "2026-01-05T00:00:00Z", "", "2026-02-30", "2026-13-01"])(
    "refuses startDate %j with 400 and no GitHub call",
    async (startDate) => {
      const { res, projects } = await post({ ...good, startDate });
      expect(res.statusCode).toBe(400);
      expect(projects.createField).not.toHaveBeenCalled();
    },
  );

  it("accepts a leap day", async () => {
    const { res } = await post({ ...good, startDate: "2028-02-29" });
    expect(res.statusCode).toBe(201);
  });

  it.each(["name", "startDate", "durationDays", "count"])("refuses a body without %s", async (key) => {
    const body: Record<string, unknown> = { ...good };
    delete body[key];
    const { res, projects } = await post(body);
    expect(res.statusCode).toBe(400);
    expect(projects.createField).not.toHaveBeenCalled();
  });

  it("refuses a blank or over-long name", async () => {
    expect((await post({ ...good, name: "   " })).res.statusCode).toBe(400);
    expect((await post({ ...good, name: "x".repeat(51) })).res.statusCode).toBe(400);
  });

  it("refuses a malformed project id", async () => {
    const { app, cookie } = await start();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects/bad%20id/iteration-fields",
      headers: { cookie, "content-type": "application/json" },
      payload: JSON.stringify(good),
    });
    expect(res.statusCode).toBe(400);
  });

  it("maps a GitHub rejection to 422 with a sanitized message", async () => {
    const createField = vi.fn(async () => {
      throw new GraphQLRequestError(null, "Name has already been taken", 200);
    });
    const { res } = await post(good, { createField });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: "Name has already been taken" });
  });
});

describe("GET /api/projects/:id/planning", () => {
  const items = [
    item("a", { iteration: "it-1", estimate: 3 }),
    item("b", { iteration: "it-1", estimate: 2 }),
    item("c", { iteration: "it-2" }),
    item("d", { estimate: 5 }),
    item("e", { iteration: "it-gone", estimate: 1 }),
  ];

  it("returns one bucket per iteration plus unscheduled, with totals that add up to the item count", async () => {
    const { app, cookie } = await start({ getProject: vi.fn(async () => project(items)) });
    const res = await app.inject({ url: `/api/projects/PVT_1/planning?iterationFieldId=${ITER}&estimateFieldId=${EST}`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const { buckets } = res.json() as { buckets: { iterationId: string | null; items: number; estimateTotal: number | null }[] };
    expect(buckets.map((b) => b.iterationId)).toEqual(["it-1", "it-2", null]);
    expect(buckets.map((b) => b.items)).toEqual([2, 1, 2]);
    expect(buckets.map((b) => b.estimateTotal)).toEqual([5, 0, 6]);
    expect(buckets.reduce((n, b) => n + b.items, 0)).toBe(items.length);
  });

  it("leaves estimate totals null without an estimate field", async () => {
    const { app, cookie } = await start({ getProject: vi.fn(async () => project(items)) });
    const res = await app.inject({ url: `/api/projects/PVT_1/planning?iterationFieldId=${ITER}`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { buckets: { estimateTotal: unknown }[] }).buckets.every((b) => b.estimateTotal === null)).toBe(true);
  });

  it("requires an iteration field id", async () => {
    const { app, cookie, projects } = await start();
    const res = await app.inject({ url: "/api/projects/PVT_1/planning", headers: { cookie } });
    expect(res.statusCode).toBe(400);
    expect(projects.getProject).not.toHaveBeenCalled();
  });

  it("returns 404 when the iteration field is not an iteration field of this project", async () => {
    const { app, cookie } = await start({ getProject: vi.fn(async () => project(items)) });
    expect((await app.inject({ url: "/api/projects/PVT_1/planning?iterationFieldId=PVTIF_other", headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/projects/PVT_1/planning?iterationFieldId=${EST}`, headers: { cookie } })).statusCode).toBe(404);
  });

  it("returns 404 when the estimate field is not a number field", async () => {
    const { app, cookie } = await start({ getProject: vi.fn(async () => project(items)) });
    const res = await app.inject({ url: `/api/projects/PVT_1/planning?iterationFieldId=${ITER}&estimateFieldId=${TEXT}`, headers: { cookie } });
    expect(res.statusCode).toBe(404);
  });
});

describe("GET /api/projects/:id/analytics", () => {
  const items = [
    // Ends in the window: two issues and one merged PR.
    item("i1", { content: issue("I_1", "CLOSED", "2026-03-03T10:00:00Z"), createdAt: "2026-03-01T10:00:00Z", status: done, isArchived: true }),
    item("i2", { content: issue("I_2", "CLOSED", "2026-03-10T10:00:00Z"), createdAt: "2026-03-06T10:00:00Z", status: done }),
    item("p1", { content: pull("PR_1", "MERGED", "2026-03-11T10:00:00Z"), createdAt: "2026-03-01T10:00:00Z", status: done }),
    // Added to the board after it closed: throughput, not cycle time.
    item("i3", { content: issue("I_3", "CLOSED", "2026-03-04T10:00:00Z"), createdAt: "2026-03-20T10:00:00Z", status: done }),
    // Not counted: open, closed without merge, reopened (closedAt kept), outside the window, a draft.
    item("i4", { content: issue("I_4", "OPEN", null), createdAt: "2026-03-01T10:00:00Z", status: todo }),
    item("p2", { content: pull("PR_2", "CLOSED", null, "2026-03-05T10:00:00Z"), createdAt: "2026-03-01T10:00:00Z", status: todo }),
    item("i5", { content: issue("I_5", "OPEN", "2026-03-05T10:00:00Z"), status: todo }),
    item("i6", { content: issue("I_6", "CLOSED", "2026-05-01T10:00:00Z"), createdAt: "2026-03-01T10:00:00Z", status: done }),
    item("d1", { status: todo }),
  ];

  it("counts closed issues and merged PRs on this board per week, reads archived items, and leaves archived items out of WIP", async () => {
    const getProject = vi.fn(async () => project(items));
    const { app, cookie } = await start({ getProject });
    const res = await app.inject({ url: "/api/projects/PVT_1/analytics?since=2026-03-02&until=2026-03-15", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(getProject).toHaveBeenCalledWith("PVT_1", "include");
    const body = res.json();
    expect(body.throughput).toEqual([
      { weekStart: "2026-03-02", count: 2, issues: 2, pulls: 0 },
      { weekStart: "2026-03-09", count: 2, issues: 1, pulls: 1 },
    ]);
    // Cycle samples: i1 2 days, i2 4 days, p1 10 days.
    expect(body.cycleTime).toEqual({ count: 3, medianDays: 4, p85Days: 10 });
    expect(body.addedAfterEnd).toBe(1);
    expect(body.wip).toEqual([
      // i1 is archived, so Done counts i2, p1, i3 and i6 only.
      { status: "Todo", count: 4 },
      { status: "Done", count: 4 },
    ]);
  });

  it("includes both ends of the window", async () => {
    const r = analyticsFor(project(items), "2026-03-03", "2026-03-10");
    expect(r.throughput.reduce((n, w) => n + w.count, 0)).toBe(3);
    const narrow = analyticsFor(project(items), "2026-03-11", "2026-03-11");
    expect(narrow.throughput).toEqual([{ weekStart: "2026-03-09", count: 1, issues: 0, pulls: 1 }]);
  });

  it("answers an empty board without dividing by zero", async () => {
    const { app, cookie } = await start({ getProject: vi.fn(async () => ({ ...project([]), status: null })) });
    const res = await app.inject({ url: "/api/projects/PVT_1/analytics?since=2026-03-02&until=2026-03-08", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      throughput: [{ weekStart: "2026-03-02", count: 0, issues: 0, pulls: 0 }],
      cycleTime: { count: 0, medianDays: null, p85Days: null },
      wip: [],
      addedAfterEnd: 0,
    });
  });

  it.each([
    ["since after until", "since=2026-03-10&until=2026-03-09"],
    ["a window over 366 days", "since=2025-01-01&until=2026-01-02"],
    ["a malformed date", "since=2026-3-1&until=2026-03-09"],
    ["an impossible date", "since=2026-02-30&until=2026-03-09"],
    ["a missing until", "since=2026-03-01"],
  ])("refuses %s with 400 and no GitHub call", async (_label, query) => {
    const { app, cookie, projects } = await start();
    const res = await app.inject({ url: `/api/projects/PVT_1/analytics?${query}`, headers: { cookie } });
    expect(res.statusCode).toBe(400);
    expect(projects.getProject).not.toHaveBeenCalled();
  });

  it("accepts a window of exactly 366 days", async () => {
    const { app, cookie } = await start();
    const res = await app.inject({ url: "/api/projects/PVT_1/analytics?since=2025-01-01&until=2026-01-01", headers: { cookie } });
    expect(res.statusCode).toBe(200);
  });
});

describe("isRealDate", () => {
  it("accepts real dates and refuses impossible ones", () => {
    expect(isRealDate("2028-02-29")).toBe(true);
    expect(isRealDate("2026-02-29")).toBe(false);
    expect(isRealDate("2026-04-31")).toBe(false);
  });
});
