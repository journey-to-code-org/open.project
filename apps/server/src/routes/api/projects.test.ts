// Project routes (DESIGN.md 5.1, WP-WEB-PROJECTS). Uses the fake GitHub port and hand-written gateways, so a
// test that reaches an unexpected gateway method fails. Items whose id starts with "X" belong to project P2.
import {
  AssigneeConflictError,
  FieldConflictError,
  GitHubRequestError,
  InvalidInputError,
  NotFoundError,
  type ActingGateways,
  type ProjectGateway,
  type RepoGateway,
} from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { toNewField } from "./projects";

const PROJECT = {
  id: "P1",
  number: 3,
  title: "Roadmap",
  url: "https://github.com/orgs/o/projects/3",
  closed: false,
  owner: "o",
  status: { id: "F_STATUS", options: [{ id: "O_TODO", name: "Todo" }] },
  fields: [
    { id: "F_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "O_TODO", name: "Todo" }] },
    { id: "F_EST", name: "Estimate", dataType: "NUMBER" },
  ],
  items: [],
};

function itemFor(id: string) {
  const projectId = id.startsWith("X") ? "P2" : "P1";
  return {
    id,
    status: null,
    content: { type: "DRAFT_ISSUE", id: `D_${id}`, title: "t", body: "" },
    assignees: [],
    fields: [],
    project: { id: projectId, title: "p", url: "u" },
  };
}

async function setup(o: { publicProjects?: string[] } = {}) {
  const store = new MemoryStore();
  const feed = new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } });
  const projects = {
    listProjects: vi.fn(async () => [{ id: "P1", number: 3, title: "Roadmap", url: "u", closed: false }]),
    createProject: vi.fn(async (_o: string, title: string) => ({ id: "P9", number: 9, title, url: "u", closed: false })),
    findProject: vi.fn(async () => ({ id: "P1", number: 3, title: "Roadmap", url: "u", closed: false, owner: "o" })),
    getProject: vi.fn(async () => PROJECT),
    getProjectFields: vi.fn(async (id: string) => (id === "P1" ? PROJECT.fields : [])),
    isPublic: vi.fn(async (id: string) => (o.publicProjects ?? []).includes(id)),
    updateProject: vi.fn(async () => {}),
    getItem: vi.fn(async (id: string) => itemFor(id)),
    createDraft: vi.fn(async (_p: string, title: string) => ({ ...itemFor("I_NEW"), content: { type: "DRAFT_ISSUE", id: "D", title, body: "" } })),
    updateDraft: vi.fn(async () => {}),
    promoteDraft: vi.fn(async (id: string) => ({ ...itemFor(id), content: { type: "ISSUE", id: "I", number: 1, title: "t", url: "u", state: "OPEN", repository: "o/r" } })),
    addItem: vi.fn(async () => itemFor("I_ADDED")),
    setStatus: vi.fn(async () => {}),
    setFieldValue: vi.fn(async () => {}),
    clearFieldValue: vi.fn(async () => {}),
    setAssignees: vi.fn(async () => {}),
    assignToMe: vi.fn(async () => {}),
    setArchived: vi.fn(async () => {}),
    deleteItem: vi.fn(async () => {}),
    moveItem: vi.fn(async () => {}),
    createField: vi.fn(async (_p: string, input: { name: string; dataType: string }) => ({ id: "F_NEW", name: input.name, dataType: input.dataType })),
    renameField: vi.fn(async () => {}),
    deleteField: vi.fn(async () => {}),
    getFieldForEdit: vi.fn(async (_p: string, fieldId: string) => ({ id: fieldId, name: "Priority", dataType: "SINGLE_SELECT", projectId: "P1", options: [] })),
    updateFieldOptions: vi.fn(async () => ({ removed: [] as string[] })),
    updateFieldIterations: vi.fn(async () => ({ removed: [] as string[] })),
  };
  const repoVisibility: Record<string, "PUBLIC" | "PRIVATE"> = { "o/public": "PUBLIC", "o/private": "PRIVATE" };
  const repos = {
    getRepo: vi.fn(async (owner: string, name: string) => {
      const visibility = repoVisibility[`${owner}/${name}`];
      if (!visibility) throw new NotFoundError(`Repository ${owner}/${name}`);
      return { id: `R_${name}`, owner, name, nameWithOwner: `${owner}/${name}`, visibility, defaultBranch: "main", archived: false, viewerPermission: "WRITE", hasDiscussionsEnabled: false, hasIssuesEnabled: true };
    }),
    orgMembers: vi.fn(async () => [
      { id: "U1", login: "mikey" },
      { id: "U2", login: "Mira" },
      { id: "U3", login: "sam" },
    ]),
  };
  const acting = { projects: projects as unknown as ProjectGateway, repos: repos as unknown as RepoGateway } as unknown as ActingGateways;
  const github = createFakeGitHubPort({ forUser: vi.fn(async () => acting), installationIdForOwner: vi.fn(async () => 42) });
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
  const sid = await store.createSession(7, 60_000);
  const cookies = { op_sid: app.signCookie(sid) };
  const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      cookies,
      ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, payload: JSON.stringify(payload ?? {}) }),
    });
  return { app, projects, repos, github, call };
}

describe("owner routes", () => {
  it("lists projects with the installed flag, and creates one", async () => {
    const { call, projects } = await setup();
    const list = await call("GET", "/api/owners/o/projects");
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ installed: true, projects: [{ id: "P1" }] });

    const created = await call("POST", "/api/owners/o/projects", { title: "Plans" });
    expect(created.statusCode).toBe(201);
    expect(projects.createProject).toHaveBeenCalledWith("o", "Plans");
    expect((await call("POST", "/api/owners/o/projects", { title: "   " })).statusCode).toBe(400);
    expect((await call("GET", "/api/owners/-bad/projects")).statusCode).toBe(400);
  });

  it("finds a project by owner and number, and maps a missing one to 404", async () => {
    const { call, projects } = await setup();
    const found = await call("GET", "/api/owners/o/projects/3");
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ id: "P1", owner: "o" });
    expect(projects.findProject).toHaveBeenCalledWith("o", 3);

    expect((await call("GET", "/api/owners/o/projects/0")).statusCode).toBe(400);
    projects.findProject.mockRejectedValueOnce(new NotFoundError("Project o#4"));
    expect((await call("GET", "/api/owners/o/projects/4")).statusCode).toBe(404);
  });

  it("filters org members by q over three pages, case-insensitively, and caps by first", async () => {
    const { call, repos } = await setup();
    const res = await call("GET", "/api/owners/o/members?q=MI&first=1");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ members: [{ id: "U1", login: "mikey" }] });
    expect(repos.orgMembers).toHaveBeenCalledWith("o", 300);

    const all = await call("GET", "/api/owners/o/members");
    expect(all.json().members).toHaveLength(3);
    expect((await call("GET", "/api/owners/o/members?first=51")).statusCode).toBe(400);
  });
});

describe("project routes", () => {
  it("reads a project with the archive state as a server argument", async () => {
    const { call, projects } = await setup();
    expect((await call("GET", "/api/projects/P1")).statusCode).toBe(200);
    expect(projects.getProject).toHaveBeenLastCalledWith("P1", "exclude");
    expect((await call("GET", "/api/projects/P1?archived=only")).statusCode).toBe(200);
    expect(projects.getProject).toHaveBeenLastCalledWith("P1", "only");
    expect((await call("GET", "/api/projects/P1?archived=sometimes")).statusCode).toBe(400);
    expect((await call("GET", "/api/projects/bad%20id")).statusCode).toBe(400);
  });

  it("renames, closes and reopens a project, refusing empty bodies", async () => {
    const { call, projects } = await setup();
    expect((await call("PATCH", "/api/projects/P1", { title: "New name" })).statusCode).toBe(204);
    expect(projects.updateProject).toHaveBeenLastCalledWith("P1", { title: "New name", shortDescription: undefined, readme: undefined, closed: undefined });
    expect((await call("PATCH", "/api/projects/P1", { closed: true })).statusCode).toBe(204);
    expect(projects.updateProject).toHaveBeenLastCalledWith("P1", { title: undefined, shortDescription: undefined, readme: undefined, closed: true });
    expect((await call("PATCH", "/api/projects/P1", {})).statusCode).toBe(400);
    expect((await call("PATCH", "/api/projects/P1", { bogus: 1 })).statusCode).toBe(400);
    expect((await call("PATCH", "/api/projects/P1", { closed: "yes" })).statusCode).toBe(400);
    expect(projects.updateProject).toHaveBeenCalledTimes(2);
  });

  it("maps a write GitHub rejects to 422, and a gateway validation error to 400", async () => {
    const { call, projects } = await setup();
    projects.updateProject.mockRejectedValueOnce(new GitHubRequestError(422, "not supported on user accounts"));
    const rejected = await call("PATCH", "/api/projects/P1", { closed: true });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json().error).toContain("not supported");

    projects.createField.mockRejectedValueOnce(new InvalidInputError("Unknown option colour"));
    const invalid = await call("POST", "/api/projects/P1/fields", { name: "Size", dataType: "TEXT" });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ error: "Unknown option colour" });
  });

  it("needs visibilityConfirm for a draft on a public project (422, gate visibility), read from GitHub (D48)", async () => {
    const { call, projects } = await setup({ publicProjects: ["P1"] });
    const refused = await call("POST", "/api/projects/P1/drafts", { title: "Idea", body: "more" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().gate).toBe("visibility");
    expect(projects.isPublic).toHaveBeenCalledWith("P1");
    expect(projects.createDraft).not.toHaveBeenCalled();

    const edit = await call("PATCH", "/api/projects/P1/items/I1/draft", { title: "New" });
    expect(edit.statusCode).toBe(422);
    expect(edit.json().gate).toBe("visibility");
    expect(projects.updateDraft).not.toHaveBeenCalled();

    expect((await call("POST", "/api/projects/P1/drafts", { title: "Idea", visibilityConfirm: "PUBLIC" })).statusCode).toBe(201);
    expect((await call("PATCH", "/api/projects/P1/items/I1/draft", { title: "New", visibilityConfirm: "PUBLIC" })).statusCode).toBe(204);
    expect(projects.createDraft).toHaveBeenCalledWith("P1", "Idea", "");
    expect(projects.updateDraft).toHaveBeenCalledWith("I1", { title: "New", body: undefined });
    // A confirm alone is not an edit.
    expect((await call("PATCH", "/api/projects/P1/items/I1/draft", { visibilityConfirm: "PUBLIC" })).statusCode).toBe(400);
    expect((await call("POST", "/api/projects/P1/drafts", { title: "Idea", visibilityConfirm: "yes" })).statusCode).toBe(400);
  });

  it("needs no confirm for drafts on a private project", async () => {
    const { call, projects } = await setup();
    expect((await call("POST", "/api/projects/P1/drafts", { title: "Idea" })).statusCode).toBe(201);
    expect((await call("PATCH", "/api/projects/P1/items/I1/draft", { body: "text" })).statusCode).toBe(204);
    expect(projects.isPublic).toHaveBeenCalledTimes(2);
  });

  it("creates drafts and adds existing issues by content node id", async () => {
    const { call, projects } = await setup();
    const draft = await call("POST", "/api/projects/P1/drafts", { title: "Idea", body: "more" });
    expect(draft.statusCode).toBe(201);
    expect(projects.createDraft).toHaveBeenCalledWith("P1", "Idea", "more");
    expect((await call("POST", "/api/projects/P1/drafts", { body: "no title" })).statusCode).toBe(400);

    const added = await call("POST", "/api/projects/P1/items", { contentId: "I_kwDO123" });
    expect(added.statusCode).toBe(201);
    expect(projects.addItem).toHaveBeenCalledWith("P1", "I_kwDO123");
    expect((await call("POST", "/api/projects/P1/items", { contentId: "has space" })).statusCode).toBe(400);
  });
});

/** Every :itemId route, with a valid body. Each must refuse an item from another project with 404. */
const ITEM_ROUTES: { name: string; method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body?: unknown; write: string; status: number }[] = [
  { name: "draft edit", method: "PATCH", path: "draft", body: { title: "New" }, write: "updateDraft", status: 204 },
  { name: "assignees", method: "PUT", path: "assignees", body: { assigneeIds: ["U1"], expectedAssigneeIds: [] }, write: "setAssignees", status: 204 },
  { name: "assign-me", method: "POST", path: "assign-me", write: "assignToMe", status: 204 },
  { name: "promote", method: "POST", path: "promote", body: { repo: "o/private" }, write: "promoteDraft", status: 201 },
  { name: "status", method: "PUT", path: "status", body: { fieldId: "F_STATUS", optionId: "O_TODO" }, write: "setStatus", status: 204 },
  { name: "set field", method: "PUT", path: "fields/F_EST", body: { value: { number: 3 } }, write: "setFieldValue", status: 204 },
  { name: "clear field", method: "DELETE", path: "fields/F_EST", write: "clearFieldValue", status: 204 },
  { name: "archive", method: "POST", path: "archive", write: "setArchived", status: 204 },
  { name: "unarchive", method: "POST", path: "unarchive", write: "setArchived", status: 204 },
  { name: "delete", method: "DELETE", path: "", write: "deleteItem", status: 204 },
  { name: "position", method: "PUT", path: "position", body: { afterItemId: null }, write: "moveItem", status: 204 },
];

describe("item routes", () => {
  for (const route of ITEM_ROUTES) {
    it(`${route.name}: succeeds for an item in the path project and refuses one from another project`, async () => {
      const { call, projects } = await setup();
      const url = (item: string) => `/api/projects/P1/items/${item}${route.path ? `/${route.path}` : ""}`;
      const write = projects[route.write as keyof typeof projects];

      const ok = await call(route.method, url("I1"), route.body);
      expect(ok.statusCode).toBe(route.status);
      expect(projects.getItem).toHaveBeenCalledWith("I1");
      expect(write).toHaveBeenCalledTimes(1);

      const foreign = await call(route.method, url("X1"), route.body);
      expect(foreign.statusCode).toBe(404);
      expect(write).toHaveBeenCalledTimes(1);

      projects.getItem.mockRejectedValueOnce(new NotFoundError("Item I2"));
      expect((await call(route.method, url("I2"), route.body)).statusCode).toBe(404);
      expect(write).toHaveBeenCalledTimes(1);

      expect((await call(route.method, `/api/projects/P1/items/bad%20id${route.path ? `/${route.path}` : ""}`, route.body)).statusCode).toBe(400);
    });
  }

  it("passes the arguments each write needs", async () => {
    const { call, projects } = await setup();
    await call("PATCH", "/api/projects/P1/items/I1/draft", { body: "text" });
    expect(projects.updateDraft).toHaveBeenCalledWith("I1", { title: undefined, body: "text" });
    await call("PUT", "/api/projects/P1/items/I1/status", { fieldId: "F_STATUS", optionId: "O_TODO" });
    expect(projects.setStatus).toHaveBeenCalledWith("P1", "I1", "F_STATUS", "O_TODO");
    await call("PUT", "/api/projects/P1/items/I1/fields/F_TAGS", { value: { multiSelectOptionIds: ["A", "B"] } });
    expect(projects.setFieldValue).toHaveBeenCalledWith("P1", "I1", "F_TAGS", { multiSelectOptionIds: ["A", "B"] });
    await call("DELETE", "/api/projects/P1/items/I1/fields/F_ITER");
    expect(projects.clearFieldValue).toHaveBeenCalledWith("P1", "I1", "F_ITER");
    await call("POST", "/api/projects/P1/items/I1/archive");
    expect(projects.setArchived).toHaveBeenLastCalledWith("P1", "I1", true);
    await call("POST", "/api/projects/P1/items/I1/unarchive");
    expect(projects.setArchived).toHaveBeenLastCalledWith("P1", "I1", false);
    await call("DELETE", "/api/projects/P1/items/I1");
    expect(projects.deleteItem).toHaveBeenCalledWith("P1", "I1");
    await call("PUT", "/api/projects/P1/items/I1/assignees", { assigneeIds: ["U1", "U2"], expectedAssigneeIds: ["U1"] });
    expect(projects.setAssignees).toHaveBeenCalledWith("I1", ["U1", "U2"], ["U1"]);
  });

  it("requires visibilityConfirm for assignee changes on an issue or pull request in a public repository", async () => {
    const { call, projects, repos } = await setup();
    const onPublic = (type: "ISSUE" | "PULL_REQUEST") => ({
      ...itemFor("I1"),
      content: { type, id: "I_pub", number: 1, title: "t", url: "u", state: "OPEN", repository: "o/public" },
    });
    for (const type of ["ISSUE", "PULL_REQUEST"] as const) {
      projects.getItem.mockResolvedValue(onPublic(type) as never);
      const set = await call("PUT", "/api/projects/P1/items/I1/assignees", { assigneeIds: ["U1"], expectedAssigneeIds: [] });
      expect(set.statusCode).toBe(422);
      expect(set.json().gate).toBe("visibility");
      const me = await call("POST", "/api/projects/P1/items/I1/assign-me");
      expect(me.statusCode).toBe(422);
      expect(projects.setAssignees).not.toHaveBeenCalled();
      expect(projects.assignToMe).not.toHaveBeenCalled();
    }
    expect(repos.getRepo).toHaveBeenCalledWith("o", "public");
    expect((await call("PUT", "/api/projects/P1/items/I1/assignees", { assigneeIds: ["U1"], expectedAssigneeIds: [], visibilityConfirm: "PUBLIC" })).statusCode).toBe(204);
    expect((await call("POST", "/api/projects/P1/items/I1/assign-me", { visibilityConfirm: "PUBLIC" })).statusCode).toBe(204);
    expect(projects.setAssignees).toHaveBeenCalledTimes(1);
    expect(projects.assignToMe).toHaveBeenCalledTimes(1);
    // A private repository needs no confirmation.
    projects.getItem.mockResolvedValue({ ...onPublic("ISSUE"), content: { ...onPublic("ISSUE").content, repository: "o/private" } } as never);
    expect((await call("POST", "/api/projects/P1/items/I1/assign-me")).statusCode).toBe(204);
  });

  it("refuses malformed bodies with 400 before any write", async () => {
    const { call, projects } = await setup();
    const bad: [string, string, unknown][] = [
      ["PATCH", "/api/projects/P1/items/I1/draft", {}],
      ["PATCH", "/api/projects/P1/items/I1/draft", { title: "" }],
      ["PUT", "/api/projects/P1/items/I1/assignees", { assigneeIds: ["U1"] }],
      ["PUT", "/api/projects/P1/items/I1/assignees", { assigneeIds: Array.from({ length: 11 }, (_, i) => `U${i}`), expectedAssigneeIds: [] }],
      ["POST", "/api/projects/P1/items/I1/promote", { repo: "not-a-repo" }],
      ["POST", "/api/projects/P1/items/I1/promote", { repo: "o/private", visibilityConfirm: "PRIVATE" }],
      ["PUT", "/api/projects/P1/items/I1/status", { fieldId: "F_STATUS" }],
      ["PUT", "/api/projects/P1/items/I1/fields/F_EST", { value: {} }],
      ["PUT", "/api/projects/P1/items/I1/fields/F_EST", { value: { text: "a", number: 1 } }],
      ["PUT", "/api/projects/P1/items/I1/fields/F_EST", { value: { bogus: 1 } }],
      ["PUT", "/api/projects/P1/items/I1/fields/F_EST", { value: { multiSelectOptionIds: ["has space"] } }],
      ["PUT", "/api/projects/P1/items/I1/position", {}],
      ["PUT", "/api/projects/P1/items/I1/position", { afterItemId: "I1" }],
    ];
    for (const [method, url, body] of bad) {
      const res = await call(method as "PUT", url, body);
      expect(res.statusCode, `${method} ${url} ${JSON.stringify(body)}`).toBe(400);
    }
    for (const write of ["updateDraft", "setAssignees", "promoteDraft", "setStatus", "setFieldValue", "moveItem"] as const) {
      expect(projects[write]).not.toHaveBeenCalled();
    }
  });

  it("maps an assignee conflict to 409", async () => {
    const { call, projects } = await setup();
    projects.setAssignees.mockRejectedValueOnce(new AssigneeConflictError("The assignees changed since you loaded them."));
    const res = await call("PUT", "/api/projects/P1/items/I1/assignees", { assigneeIds: ["U1"], expectedAssigneeIds: [] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("assignees changed");
  });

  it("maps a status write GitHub rejects to 422", async () => {
    const { call, projects } = await setup();
    projects.setStatus.mockRejectedValueOnce(new GitHubRequestError(422, "The option does not exist"));
    expect((await call("PUT", "/api/projects/P1/items/I1/status", { fieldId: "F_STATUS", optionId: "O_GONE" })).statusCode).toBe(422);
  });

  it("checks that the item a move goes after is in the path project", async () => {
    const { call, projects } = await setup();
    expect((await call("PUT", "/api/projects/P1/items/I1/position", { afterItemId: "I2" })).statusCode).toBe(204);
    expect(projects.moveItem).toHaveBeenCalledWith("P1", "I1", "I2");
    expect((await call("PUT", "/api/projects/P1/items/I1/position", { afterItemId: "X9" })).statusCode).toBe(404);
    expect(projects.moveItem).toHaveBeenCalledTimes(1);
  });
});

describe("promote visibility (D37)", () => {
  it("refuses a PUBLIC repository without visibilityConfirm with 422 and writes nothing", async () => {
    const { call, projects, repos } = await setup();
    const res = await call("POST", "/api/projects/P1/items/I1/promote", { repo: "o/public" });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toContain("public");
    expect(repos.getRepo).toHaveBeenCalledWith("o", "public");
    expect(projects.promoteDraft).not.toHaveBeenCalled();
  });

  it("promotes into a PUBLIC repository with visibilityConfirm, and into a private one without it", async () => {
    const { call, projects } = await setup();
    const pub = await call("POST", "/api/projects/P1/items/I1/promote", { repo: "o/public", visibilityConfirm: "PUBLIC" });
    expect(pub.statusCode).toBe(201);
    expect(projects.promoteDraft).toHaveBeenLastCalledWith("I1", "o/public");
    const priv = await call("POST", "/api/projects/P1/items/I1/promote", { repo: "o/private" });
    expect(priv.statusCode).toBe(201);
    expect(projects.promoteDraft).toHaveBeenCalledTimes(2);
  });

  it("returns 404 for a repository the caller cannot read", async () => {
    const { call, projects } = await setup();
    expect((await call("POST", "/api/projects/P1/items/I1/promote", { repo: "o/secret", visibilityConfirm: "PUBLIC" })).statusCode).toBe(404);
    expect(projects.promoteDraft).not.toHaveBeenCalled();
  });
});

describe("field routes", () => {
  it("creates each field type with the exact input", async () => {
    const { call, projects } = await setup();
    const cases: [unknown, unknown][] = [
      [{ name: "Notes", dataType: "TEXT" }, { name: "Notes", dataType: "TEXT" }],
      [
        { name: "Size", dataType: "SINGLE_SELECT", options: [{ name: "S", color: "GREEN" }] },
        { name: "Size", dataType: "SINGLE_SELECT", options: [{ name: "S", color: "GREEN" }] },
      ],
      [
        { name: "Tags", dataType: "MULTI_SELECT", options: [{ name: "a", color: "GRAY", description: "d" }] },
        { name: "Tags", dataType: "MULTI_SELECT", options: [{ name: "a", color: "GRAY", description: "d" }] },
      ],
      [
        { name: "Sprint", dataType: "ITERATION", startDate: "2026-12-01", durationDays: 14, count: 4 },
        { name: "Sprint", dataType: "ITERATION", startDate: "2026-12-01", durationDays: 14, count: 4 },
      ],
    ];
    for (const [body, input] of cases) {
      const res = await call("POST", "/api/projects/P1/fields", body);
      expect(res.statusCode).toBe(201);
      expect(projects.createField).toHaveBeenLastCalledWith("P1", input);
    }
  });

  it("refuses field bodies that do not match the data type", async () => {
    const { call, projects } = await setup();
    const bad = [
      { name: "x", dataType: "ASSIGNEES" },
      { name: "", dataType: "TEXT" },
      { name: "Size", dataType: "SINGLE_SELECT" },
      { name: "Size", dataType: "SINGLE_SELECT", options: [] },
      { name: "Size", dataType: "SINGLE_SELECT", options: [{ name: "S", color: "TEAL" }] },
      { name: "Size", dataType: "TEXT", options: [{ name: "S", color: "GRAY" }] },
      { name: "Sprint", dataType: "ITERATION", startDate: "2026-12-01", durationDays: 14 },
      { name: "Sprint", dataType: "ITERATION", startDate: "soon", durationDays: 14, count: 2 },
      { name: "Sprint", dataType: "ITERATION", startDate: "2026-12-01", durationDays: 91, count: 2 },
    ];
    for (const body of bad) {
      expect((await call("POST", "/api/projects/P1/fields", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(projects.createField).not.toHaveBeenCalled();
  });

  it("renames and deletes a field of the path project, and 404s a field from elsewhere", async () => {
    const { call, projects } = await setup();
    expect((await call("PATCH", "/api/projects/P1/fields/F_EST", { name: "Points" })).statusCode).toBe(204);
    expect(projects.renameField).toHaveBeenCalledWith("F_EST", "Points");
    expect((await call("DELETE", "/api/projects/P1/fields/F_EST")).statusCode).toBe(204);
    expect(projects.deleteField).toHaveBeenCalledWith("F_EST");

    expect((await call("PATCH", "/api/projects/P1/fields/F_OTHER", { name: "Points" })).statusCode).toBe(404);
    expect((await call("DELETE", "/api/projects/P1/fields/F_OTHER")).statusCode).toBe(404);
    expect(projects.renameField).toHaveBeenCalledTimes(1);
    expect(projects.deleteField).toHaveBeenCalledTimes(1);
    // Membership is checked with the fields-only read, never by reading every item.
    expect(projects.getProjectFields).toHaveBeenCalledWith("P1");
    expect(projects.getProject).not.toHaveBeenCalled();
    expect((await call("PATCH", "/api/projects/P1/fields/F_EST", { name: "" })).statusCode).toBe(400);
  });

  it("maps a built-in field refusal from the gateway to 400", async () => {
    const { call, projects } = await setup();
    projects.deleteField.mockRejectedValueOnce(new InvalidInputError("ASSIGNEES is a built-in field and cannot be changed here"));
    const res = await call("DELETE", "/api/projects/P1/fields/F_EST");
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("built-in");
  });
});

describe("field options and iterations (D21, D47)", () => {
  const optionBody = { options: [{ id: "o1", name: "High", color: "RED" }, { name: "Medium", color: "YELLOW" }], expectedOptionIds: ["o1", "o2"], removeOptionIds: ["o2"] };
  const iterationBody = {
    iterations: [{ id: "i1", title: "Sprint 1", startDate: "2026-12-01", duration: 14 }, { title: "Sprint 2", startDate: "2026-12-15", duration: 14 }],
    expectedIterationIds: ["i0", "i1"],
    removeIterationIds: [],
  };

  it("reads a field for editing and passes edits through to the gateway as the signed-in person", async () => {
    const { call, projects } = await setup();
    expect((await call("GET", "/api/projects/P1/fields/F_PRI/edit")).json()).toMatchObject({ id: "F_PRI", dataType: "SINGLE_SELECT" });
    expect(projects.getFieldForEdit).toHaveBeenCalledWith("P1", "F_PRI");
    projects.updateFieldOptions.mockResolvedValueOnce({ removed: ["o2"] });
    const res = await call("PUT", "/api/projects/P1/fields/F_PRI/options", optionBody);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: ["o2"] });
    expect(projects.updateFieldOptions).toHaveBeenCalledWith("P1", "F_PRI", optionBody);
    expect((await call("PUT", "/api/projects/P1/fields/F_SPRINT/iterations", iterationBody)).statusCode).toBe(200);
    expect(projects.updateFieldIterations).toHaveBeenCalledWith("P1", "F_SPRINT", iterationBody);
  });

  it("maps a stale edit to 409 and an unconfirmed removal to 400", async () => {
    const { call, projects } = await setup();
    projects.updateFieldOptions.mockRejectedValueOnce(new FieldConflictError());
    expect((await call("PUT", "/api/projects/P1/fields/F_PRI/options", optionBody)).statusCode).toBe(409);
    projects.updateFieldIterations.mockRejectedValueOnce(new InvalidInputError('This change removes the iteration "Sprint 0", which clears its value on every item. Confirm the removal to go ahead.'));
    const res = await call("PUT", "/api/projects/P1/fields/F_SPRINT/iterations", iterationBody);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("Confirm the removal");
  });

  it("refuses malformed bodies before the gateway", async () => {
    const { call, projects } = await setup();
    const badOptions = [
      { ...optionBody, options: [] },
      { ...optionBody, options: [{ name: "X", color: "TEAL" }] },
      { options: optionBody.options, expectedOptionIds: ["o1"] },
    ];
    for (const body of badOptions) expect((await call("PUT", "/api/projects/P1/fields/F_PRI/options", body)).statusCode, JSON.stringify(body)).toBe(400);
    const badIterations = [
      { ...iterationBody, iterations: [{ title: "X", startDate: "soon", duration: 14 }] },
      { ...iterationBody, iterations: [{ title: "X", startDate: "2026-12-01", duration: 91 }] },
      { ...iterationBody, iterations: [{ title: " ", startDate: "2026-12-01", duration: 7 }] },
    ];
    for (const body of badIterations) expect((await call("PUT", "/api/projects/P1/fields/F_SPRINT/iterations", body)).statusCode, JSON.stringify(body)).toBe(400);
    expect(projects.updateFieldOptions).not.toHaveBeenCalled();
    expect(projects.updateFieldIterations).not.toHaveBeenCalled();
  });
});

describe("toNewField", () => {
  it("drops nothing and adds nothing for a valid input, and refuses mixed keys", () => {
    expect(toNewField({ name: "n", dataType: "DATE" })).toEqual({ name: "n", dataType: "DATE" });
    expect(typeof toNewField({ name: "n", dataType: "DATE", count: 2 })).toBe("string");
    expect(typeof toNewField({ name: "n", dataType: "ITERATION", startDate: "2026-01-01", durationDays: 7, count: 1, options: [] })).toBe("string");
  });
});

describe("sign-in", () => {
  it("requires a session for every project route", async () => {
    const { app } = await setup();
    expect((await app.inject({ url: "/api/projects/P1" })).statusCode).toBe(401);
  });
});
