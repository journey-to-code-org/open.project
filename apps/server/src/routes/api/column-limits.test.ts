// Column limit routes (migration 013). The fake GitHub port answers with hand-written gateways, so a test that
// reaches an unexpected gateway method fails. Session user 7 calls.
import { NotFoundError, type ActingGateways } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";

const PROJECT_ID = "PVT_p1";
const FIELDS = [
  { id: "F_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "O_TODO", name: "Todo" }, { id: "O_PROG", name: "In progress" }] },
  { id: "F_NOTE", name: "Note", dataType: "TEXT" },
];

async function setup(o: { readable?: boolean; canUpdate?: boolean } = {}) {
  const store = new MemoryStore();
  const feed = new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } });
  const projects = {
    getProjectOwner: vi.fn(async (id: string) => {
      if (o.readable === false || id !== PROJECT_ID) throw new NotFoundError(`Project ${id}`);
      return "acme";
    }),
    viewerCanUpdate: vi.fn(async () => o.canUpdate ?? true),
    getProjectFields: vi.fn(async () => FIELDS),
  };
  const github = createFakeGitHubPort({ forUser: vi.fn(async () => ({ projects }) as unknown as ActingGateways) });
  const app = await buildApp({ store, github, processor: {} as never, feed, sessionSecret: "x".repeat(32), webhookSecret: "w", webUrl: "http://web", publicUrl: "http://api" });
  const sid = app.signCookie(await store.createSession(7, 60_000));
  const call = (method: "GET" | "PUT", url: string, payload?: unknown) =>
    app.inject({ method, url, cookies: { op_sid: sid }, ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, payload: JSON.stringify(payload) }) });
  return { store, projects, call };
}

const url = `/api/projects/${PROJECT_ID}/column-limits`;

describe("column limits", () => {
  it("sets a limit as a person who can write the project, and reads it back", async () => {
    const { store, call } = await setup();
    expect((await call("PUT", url, { fieldId: "F_STATUS", optionId: "O_PROG", limit: 3 })).statusCode).toBe(204);
    expect((await call("GET", url)).json()).toEqual({ limits: [{ fieldId: "F_STATUS", optionId: "O_PROG", limit: 3 }] });
    expect((await store.columnLimits(PROJECT_ID))[0]?.setBy).toBe(7);
  });

  it("removes a limit with 0", async () => {
    const { call } = await setup();
    await call("PUT", url, { fieldId: "F_STATUS", optionId: "O_PROG", limit: 3 });
    expect((await call("PUT", url, { fieldId: "F_STATUS", optionId: "O_PROG", limit: 0 })).statusCode).toBe(204);
    expect((await call("GET", url)).json()).toEqual({ limits: [] });
  });

  it("refuses a person GitHub says cannot change the project", async () => {
    const { store, call } = await setup({ canUpdate: false });
    const r = await call("PUT", url, { fieldId: "F_STATUS", optionId: "O_PROG", limit: 3 });
    expect(r.statusCode).toBe(403);
    expect(await store.columnLimits(PROJECT_ID)).toEqual([]);
  });

  it("answers 404 to someone who cannot read the project, for reads and writes", async () => {
    const { call } = await setup({ readable: false });
    expect((await call("GET", url)).statusCode).toBe(404);
    expect((await call("PUT", url, { fieldId: "F_STATUS", optionId: "O_PROG", limit: 3 })).statusCode).toBe(404);
  });

  it("refuses a field that isn't single-select, an option not in the field, and a limit out of range", async () => {
    const { call } = await setup();
    expect((await call("PUT", url, { fieldId: "F_NOTE", optionId: "O_PROG", limit: 3 })).statusCode).toBe(400);
    expect((await call("PUT", url, { fieldId: "F_STATUS", optionId: "O_GONE", limit: 3 })).statusCode).toBe(400);
    for (const limit of [1000, 2.5, -1, "many"]) expect((await call("PUT", url, { fieldId: "F_STATUS", optionId: "O_PROG", limit })).statusCode).toBe(400);
  });
});
