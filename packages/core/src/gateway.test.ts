import { describe, expect, it, vi } from "vitest";
import { AccessGateway } from "./access";
import { ProjectGateway, toBoard } from "./gateway";
import { createActingGateways, createReadGateways } from "./gateways";
import { fakeRest } from "./testing";
import { iterationBuckets } from "./planning";
import { AssigneeConflictError, GraphQLWriteBlockedError, InvalidInputError, NotFoundError, type GraphQLFn, type Project } from "./types";

const draftRaw = (id: string, title: string, status?: { optionId: string; name: string }) => ({
  id,
  type: "DRAFT_ISSUE",
  fieldValueByName: status ?? null,
  content: { id: `DI_${id}`, title, body: "" },
});

function fakeGql(responses: Record<string, unknown[]>) {
  const calls: { op: string; vars: Record<string, unknown> | undefined }[] = [];
  const fn = vi.fn(async (query: string, vars?: Record<string, unknown>) => {
    const op = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "?";
    calls.push({ op, vars });
    const queue = responses[op];
    if (!queue?.length) throw new Error(`unexpected ${op}`);
    return queue.shift();
  }) as unknown as GraphQLFn;
  return { fn, calls };
}

describe("ProjectGateway", () => {
  it("lists projects for an org or user owner", async () => {
    const { fn } = fakeGql({
      ListProjects: [
        { repositoryOwner: { projectsV2: { nodes: [{ id: "P1", number: 1, title: "Roadmap", url: "u", closed: false }, null] } } },
      ],
    });
    const projects = await new ProjectGateway(fn).listProjects("journey-to-code-org");
    expect(projects.map((p) => p.title)).toEqual(["Roadmap"]);
  });

  it("creates a project for an owner, resolving its node id first", async () => {
    const { fn, calls } = fakeGql({
      OwnerId: [{ repositoryOwner: { id: "O1" } }],
      CreateProject: [
        { createProjectV2: { projectV2: { id: "P9", number: 1, title: "open.project", url: "u", closed: false } } },
      ],
    });
    const project = await new ProjectGateway(fn).createProject("journey-to-code-org", "  open.project ");
    expect(calls.map((c) => c.op)).toEqual(["OwnerId", "CreateProject"]);
    expect(calls[1]?.vars).toEqual({ ownerId: "O1", title: "open.project" });
    expect(project).toMatchObject({ id: "P9", title: "open.project" });
  });

  it("rejects an empty project title and unknown owners on create", async () => {
    const { fn } = fakeGql({ OwnerId: [{ repositoryOwner: null }] });
    const gw = new ProjectGateway(fn);
    await expect(gw.createProject("org", "   ")).rejects.toThrow(/title/);
    await expect(gw.createProject("nope", "Roadmap")).rejects.toThrow(/not found/);
  });

  it("throws NotFound for an unknown owner", async () => {
    const { fn } = fakeGql({ ListProjects: [{ repositoryOwner: null }] });
    await expect(new ProjectGateway(fn).listProjects("nope")).rejects.toThrow(/not found/);
  });

  it("pages through all project items and maps status", async () => {
    const page = (nodes: unknown[], next: string | null) => ({
      node: {
        id: "P1",
        number: 3,
        title: "Roadmap",
        url: "u",
        closed: false,
        owner: { login: "org" },
        field: { id: "F1", options: [{ id: "todo", name: "Todo" }, { id: "done", name: "Done" }] },
        fields: { nodes: [{ id: "F1", name: "Status", dataType: "SINGLE_SELECT", options: [] }, {}] },
        items: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes },
      },
    });
    const { fn, calls } = fakeGql({
      GetProject: [
        page([draftRaw("I1", "One", { optionId: "todo", name: "Todo" })], "c1"),
        page([draftRaw("I2", "Two"), { id: "I3", type: "REDACTED", fieldValueByName: null, content: null }], null),
      ],
    });
    const project = await new ProjectGateway(fn).getProject("P1");
    expect(calls.map((c) => c.vars?.after)).toEqual([null, "c1"]);
    expect(project.items).toHaveLength(3);
    expect(project.items[0]?.status).toEqual({ id: "todo", name: "Todo" });
    expect(project.items[2]?.content.type).toBe("REDACTED");

    const board = toBoard(project);
    expect(board.map((c) => [c.option?.name ?? null, c.items.length])).toEqual([
      [null, 2],
      ["Todo", 1],
      ["Done", 0],
    ]);
  });

  it("creates a draft with a trimmed title and rejects empty ones", async () => {
    const { fn, calls } = fakeGql({
      AddDraft: [{ addProjectV2DraftIssue: { projectItem: draftRaw("I9", "Ship it") } }],
    });
    const gw = new ProjectGateway(fn);
    const item = await gw.createDraft("P1", "  Ship it  ", "details");
    expect(calls[0]?.vars).toEqual({ projectId: "P1", title: "Ship it", body: "details" });
    expect(item.content).toMatchObject({ type: "DRAFT_ISSUE", title: "Ship it" });
    await expect(gw.createDraft("P1", "   ")).rejects.toThrow(/title/);
  });

  it("promotes a draft by resolving the repository id first", async () => {
    const { fn, calls } = fakeGql({
      RepositoryId: [{ repository: { id: "R1" } }],
      ConvertDraft: [
        {
          convertProjectV2DraftIssueItemToIssue: {
            item: {
              id: "I9",
              type: "ISSUE",
              fieldValueByName: null,
              content: { id: "IS1", number: 7, title: "Ship it", url: "u", issueState: "OPEN", repository: { nameWithOwner: "org/app" } },
            },
          },
        },
      ],
    });
    const item = await new ProjectGateway(fn).promoteDraft("I9", "org/app");
    expect(calls.map((c) => c.op)).toEqual(["RepositoryId", "ConvertDraft"]);
    expect(calls[1]?.vars).toEqual({ itemId: "I9", repositoryId: "R1" });
    expect(item.content).toMatchObject({ type: "ISSUE", number: 7, repository: "org/app" });
  });

  it("maps custom fields and their values, skipping fields it doesn't edit", async () => {
    const withValues = {
      ...draftRaw("I1", "Plan it"),
      fieldValues: {
        nodes: [
          { text: "Notes", field: { id: "FT", name: "Notes", dataType: "TEXT" } },
          { number: 5, field: { id: "FN", name: "Points", dataType: "NUMBER" } },
          { date: "2026-12-01", field: { id: "FD", name: "Due", dataType: "DATE" } },
          { optionId: "hi", name: "High", field: { id: "FP", name: "Priority", dataType: "SINGLE_SELECT" } },
          { iterationId: "it1", title: "Sprint 1", field: { id: "FI", name: "Iteration", dataType: "ITERATION" } },
          {},
        ],
      },
    };
    const { fn } = fakeGql({
      GetProject: [
        {
          node: {
            id: "P1",
            number: 3,
            title: "Roadmap",
            url: "u",
            closed: false,
            owner: { login: "org" },
            field: null,
            fields: {
              nodes: [
                { id: "FT", name: "Notes", dataType: "TEXT" },
                { id: "FP", name: "Priority", dataType: "SINGLE_SELECT", options: [{ id: "hi", name: "High" }] },
                {
                  id: "FI",
                  name: "Iteration",
                  dataType: "ITERATION",
                  configuration: { iterations: [{ id: "it1", title: "Sprint 1", startDate: "2026-12-01", duration: 14 }] },
                },
                {},
              ],
            },
            items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [withValues] },
          },
        },
      ],
    });
    const project = await new ProjectGateway(fn).getProject("P1");
    expect(project.fields.map((f) => f.name)).toEqual(["Notes", "Priority", "Iteration"]);
    expect(project.fields[1]?.options).toEqual([{ id: "hi", name: "High" }]);
    expect(project.fields[2]?.iterations?.[0]).toMatchObject({ id: "it1", title: "Sprint 1" });
    const values = project.items[0]?.fields ?? [];
    expect(values.map((v) => [v.name, v.value, v.display])).toEqual([
      ["Notes", "Notes", "Notes"],
      ["Points", 5, "5"],
      ["Due", "2026-12-01", "2026-12-01"],
      ["Priority", "hi", "High"],
      ["Iteration", "it1", "Sprint 1"],
    ]);
  });

  it("sets exactly one field value per call", async () => {
    const { fn, calls } = fakeGql({ SetFieldValue: [{ updateProjectV2ItemFieldValue: { projectV2Item: { id: "I1" } } }] });
    const gw = new ProjectGateway(fn);
    await gw.setFieldValue("P1", "I1", "FN", { number: 8 });
    expect(calls[0]?.vars).toEqual({ projectId: "P1", itemId: "I1", fieldId: "FN", value: { number: 8 } });
    await expect(gw.setFieldValue("P1", "I1", "FN", {})).rejects.toThrow(/exactly one/);
    await expect(gw.setFieldValue("P1", "I1", "FN", { text: "a", number: 1 })).rejects.toThrow(/exactly one/);
  });

  it("assigns the caller to a draft alongside existing assignees, once", async () => {
    const item = (assignees: { id: string; login: string }[]) => ({
      node: {
        ...draftRaw("I1", "Plan it"),
        project: { id: "P1", title: "Roadmap", url: "u" },
        content: { id: "DI_I1", title: "Plan it", body: "", assignees: { nodes: assignees } },
      },
    });
    const { fn, calls } = fakeGql({
      GetItem: [item([{ id: "U2", login: "other" }]), item([{ id: "ME", login: "me" }])],
      Viewer: [{ viewer: { id: "ME" } }, { viewer: { id: "ME" } }],
      AssignDraft: [{ updateProjectV2DraftIssue: { draftIssue: { id: "DI_I1" } } }],
    });
    const gw = new ProjectGateway(fn);
    await gw.assignToMe("I1");
    expect(calls.map((c) => c.op)).toEqual(["GetItem", "Viewer", "AssignDraft"]);
    expect(calls[2]?.vars).toEqual({ draftId: "DI_I1", assigneeIds: ["U2", "ME"] });
    await gw.assignToMe("I1"); // already assigned: no mutation
    expect(calls.map((c) => c.op).at(-1)).toBe("Viewer");
  });

  it("rejects malformed repo names before calling GitHub", async () => {
    const { fn } = fakeGql({});
    await expect(new ProjectGateway(fn).promoteDraft("I9", "just-a-name")).rejects.toThrow(/owner\/name/);
  });

  it("updates only the project fields it is given, and refuses an empty update or title", async () => {
    const { fn, calls } = fakeGql({ UpdateProject: [{ updateProjectV2: { projectV2: { id: "P1" } } }] });
    const gw = new ProjectGateway(fn);
    await gw.updateProject("P1", { title: "  Roadmap  ", closed: true });
    expect(calls[0]?.vars).toMatchObject({ projectId: "P1", title: "Roadmap", closed: true });
    expect(calls[0]?.vars?.shortDescription).toBeUndefined();
    await expect(gw.updateProject("P1", {})).rejects.toThrow(/Nothing to update/);
    await expect(gw.updateProject("P1", {})).rejects.toBeInstanceOf(InvalidInputError);
    await expect(gw.updateProject("P1", { title: "  " })).rejects.toThrow(/title/);
    expect(calls).toHaveLength(1);
  });

  it("changes a draft's title and body by resolving the draft id first, and refuses issues", async () => {
    const item = (type: "DRAFT_ISSUE" | "ISSUE") => ({
      node: {
        id: "I1",
        type,
        fieldValueByName: null,
        project: { id: "P1", title: "Roadmap", url: "u" },
        content:
          type === "DRAFT_ISSUE"
            ? { id: "DI_1", title: "Old", body: "" }
            : { id: "IS_1", number: 4, title: "Old", url: "u", issueState: "OPEN", repository: { nameWithOwner: "org/app" } },
      },
    });
    const { fn, calls } = fakeGql({
      GetItem: [item("DRAFT_ISSUE"), item("ISSUE")],
      UpdateDraft: [{ updateProjectV2DraftIssue: { draftIssue: { id: "DI_1" } } }],
    });
    const gw = new ProjectGateway(fn);
    await gw.updateDraft("I1", { title: "New", body: "" });
    expect(calls.map((c) => c.op)).toEqual(["GetItem", "UpdateDraft"]);
    expect(calls[1]?.vars).toEqual({ draftId: "DI_1", title: "New", body: "" });
    await expect(gw.updateDraft("I1", { title: "x" })).rejects.toThrow(/draft/);
    expect(calls.map((c) => c.op)).toEqual(["GetItem", "UpdateDraft", "GetItem"]);
  });

  it("sends the draft's assignees when a draft is created with them", async () => {
    const { fn, calls } = fakeGql({ AddDraft: [{ addProjectV2DraftIssue: { projectItem: draftRaw("I8", "Plan") } }] });
    await new ProjectGateway(fn).createDraft("P1", "Plan", undefined, ["U1"]);
    expect(calls[0]?.vars).toEqual({ projectId: "P1", title: "Plan", body: "", assigneeIds: ["U1"] });
  });

  it("sets assignees only when the current list matches the expected list, and writes the full list", async () => {
    const draft = (assignees: { id: string; login: string }[]) => ({
      node: {
        ...draftRaw("I1", "Plan"),
        project: { id: "P1", title: "Roadmap", url: "u" },
        content: { id: "DI_1", title: "Plan", body: "", assignees: { nodes: assignees } },
      },
    });
    const page = (nodes: { id: string; login: string }[], hasNextPage: boolean) => ({
      node: { assignees: { pageInfo: { hasNextPage, endCursor: hasNextPage ? "c" : null }, nodes } },
    });
    const { fn, calls } = fakeGql({
      GetItem: [draft([{ id: "U1", login: "a" }]), draft([{ id: "U1", login: "a" }])],
      ContentAssignees: [page([{ id: "U1", login: "a" }], false), page([{ id: "U2", login: "b" }], false)],
      UpdateDraft: [{ updateProjectV2DraftIssue: { draftIssue: { id: "DI_1" } } }],
    });
    const gw = new ProjectGateway(fn);
    await gw.setAssignees("I1", ["U1", "U3"], ["U1"]);
    expect(calls.at(-1)).toMatchObject({ op: "UpdateDraft", vars: { draftId: "DI_1", assigneeIds: ["U1", "U3"] } });
    await expect(gw.setAssignees("I1", ["U1"], ["U1"])).rejects.toBeInstanceOf(AssigneeConflictError);
    expect(calls.filter((c) => c.op === "UpdateDraft")).toHaveLength(1);
  });

  it("writes issue and pull request assignees through their own mutations", async () => {
    const content = (type: "ISSUE" | "PULL_REQUEST") => ({
      node: {
        id: "I2",
        type,
        fieldValueByName: null,
        project: { id: "P1", title: "Roadmap", url: "u" },
        content: { id: type === "ISSUE" ? "IS_1" : "PR_1", number: 2, title: "t", url: "u", issueState: "OPEN", repository: { nameWithOwner: "o/r" } },
      },
    });
    const assignees = (nodes: unknown[]) => ({ node: { assignees: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
    const { fn, calls } = fakeGql({
      GetItem: [content("ISSUE"), content("PULL_REQUEST")],
      ContentAssignees: [assignees([]), assignees([])],
      SetAssigneesContent: [{ updateIssue: { issue: { id: "IS_1" } } }],
      SetAssigneesPull: [{ updatePullRequest: { pullRequest: { id: "PR_1" } } }],
    });
    const gw = new ProjectGateway(fn);
    await gw.setAssignees("I2", ["U9"], []);
    await gw.setAssignees("I2", ["U9"], []);
    expect(calls.map((c) => c.op)).toEqual(["GetItem", "ContentAssignees", "SetAssigneesContent", "GetItem", "ContentAssignees", "SetAssigneesPull"]);
    expect(calls[2]?.vars).toEqual({ id: "IS_1", assigneeIds: ["U9"] });
    expect(calls[5]?.vars).toEqual({ pullRequestId: "PR_1", assigneeIds: ["U9"] });
  });

  it("refuses to write assignees from a list it could not read in full", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: `U${i}`, login: `u${i}` }));
    const item = {
      node: {
        ...draftRaw("I1", "Plan"),
        project: { id: "P1", title: "Roadmap", url: "u" },
        content: { id: "DI_1", title: "Plan", body: "", assignees: { nodes: [] } },
      },
    };
    const { fn, calls } = fakeGql({
      GetItem: [item],
      ContentAssignees: [
        { node: { assignees: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: full } } },
        { node: { assignees: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "U100", login: "x" }] } } },
      ],
    });
    await expect(new ProjectGateway(fn).setAssignees("I1", [], [])).rejects.toThrow(/partial list/);
    expect(calls.some((c) => c.op === "UpdateDraft")).toBe(false);
  });

  it("validates new fields and generates iteration periods from the start date", async () => {
    const { fn, calls } = fakeGql({
      CreateField: [
        {
          createProjectV2Field: {
            projectV2Field: {
              id: "F_IT",
              name: "Sprint",
              dataType: "ITERATION",
              configuration: {
                completedIterations: [{ id: "it1" }],
                iterations: [
                  { id: "it1", title: "Iteration 1", startDate: "2026-12-01", duration: 14 },
                  { id: "it2", title: "Iteration 2", startDate: "2026-12-15", duration: 14 },
                ],
              },
            },
          },
        },
      ],
    });
    const gw = new ProjectGateway(fn);
    const field = await gw.createField("P1", { name: " Sprint ", dataType: "ITERATION", startDate: "2026-12-01", durationDays: 14, count: 2 });
    expect(calls[0]?.vars).toMatchObject({
      name: "Sprint",
      dataType: "ITERATION",
      iterationConfiguration: {
        startDate: "2026-12-01",
        duration: 14,
        iterations: [
          { title: "Iteration 1", startDate: "2026-12-01", duration: 14 },
          { title: "Iteration 2", startDate: "2026-12-15", duration: 14 },
        ],
      },
    });
    expect(field.iterations?.map((i) => [i.id, i.completed])).toEqual([
      ["it1", true],
      ["it2", false],
    ]);
    await expect(gw.createField("P1", { name: "S", dataType: "ITERATION", startDate: "2026-02-30", durationDays: 14, count: 2 })).rejects.toThrow(/date/);
    await expect(gw.createField("P1", { name: "S", dataType: "ITERATION", startDate: "2026-12-01", durationDays: 0, count: 2 })).rejects.toThrow(/1 to 90/);
    expect(calls).toHaveLength(1);
  });

  it("sends the right option list for single and multi select, with descriptions defaulting to empty", async () => {
    const { fn, calls } = fakeGql({
      CreateField: [
        { createProjectV2Field: { projectV2Field: { id: "F1", name: "Priority", dataType: "SINGLE_SELECT", options: [{ id: "o1", name: "High" }] } } },
        { createProjectV2Field: { projectV2Field: { id: "F2", name: "Areas", dataType: "MULTI_SELECT", options: [{ id: "o2", name: "API" }] } } },
      ],
    });
    const gw = new ProjectGateway(fn);
    await gw.createField("P1", { name: "Priority", dataType: "SINGLE_SELECT", options: [{ name: "High", color: "RED" }] });
    await gw.createField("P1", { name: "Areas", dataType: "MULTI_SELECT", options: [{ name: "API", color: "BLUE", description: "Backend" }] });
    expect(calls[0]?.vars?.singleSelectOptions).toEqual([{ name: "High", color: "RED", description: "" }]);
    expect(calls[0]?.vars?.multiSelectOptions).toBeUndefined();
    expect(calls[1]?.vars?.multiSelectOptions).toEqual([{ name: "API", color: "BLUE", description: "Backend" }]);
    await expect(gw.createField("P1", { name: "X", dataType: "SINGLE_SELECT", options: [] })).rejects.toThrow(/at least one/);
    await expect(gw.createField("P1", { name: "X", dataType: "SINGLE_SELECT", options: [{ name: "a", color: "MAUVE" }] })).rejects.toThrow(/colour/);
  });

  it("renames and deletes only custom fields", async () => {
    const { fn, calls } = fakeGql({
      FieldDataType: [{ node: { id: "F_T", dataType: "TEXT" } }, { node: { id: "F_L", dataType: "LABELS" } }, { node: { id: "F_L", dataType: "LABELS" } }],
      RenameField: [{ updateProjectV2Field: { projectV2Field: { id: "F_T", name: "Notes" } } }],
      DeleteField: [{ deleteProjectV2Field: { clientMutationId: null } }],
    });
    const gw = new ProjectGateway(fn);
    await gw.renameField("F_T", "Notes");
    expect(calls[1]?.vars).toEqual({ fieldId: "F_T", name: "Notes" });
    await expect(gw.renameField("F_L", "Tags")).rejects.toThrow(/built-in/);
    await expect(gw.deleteField("F_L")).rejects.toThrow(/built-in/);
    expect(calls.map((c) => c.op)).toEqual(["FieldDataType", "RenameField", "FieldDataType", "FieldDataType"]);
  });

  it("archives, unarchives, deletes, moves and clears items with the matching documents", async () => {
    const { fn, calls } = fakeGql({
      ArchiveItem: [{ archiveProjectV2Item: { item: { id: "I1" } } }],
      UnarchiveItem: [{ unarchiveProjectV2Item: { item: { id: "I1" } } }],
      DeleteItem: [{ deleteProjectV2Item: { deletedItemId: "I1" } }],
      MoveItem: [{ updateProjectV2ItemPosition: { items: { nodes: [] } } }],
      ClearFieldValue: [{ clearProjectV2ItemFieldValue: { projectV2Item: { id: "I1" } } }],
    });
    const gw = new ProjectGateway(fn);
    await gw.setArchived("P1", "I1", true);
    await gw.setArchived("P1", "I1", false);
    await gw.deleteItem("P1", "I1");
    await gw.moveItem("P1", "I1", null);
    await gw.clearFieldValue("P1", "I1", "F1");
    expect(calls.map((c) => c.op)).toEqual(["ArchiveItem", "UnarchiveItem", "DeleteItem", "MoveItem", "ClearFieldValue"]);
    expect(calls[3]?.vars).toEqual({ projectId: "P1", itemId: "I1", afterId: null });
    expect(calls[4]?.vars).toEqual({ projectId: "P1", itemId: "I1", fieldId: "F1" });
  });

  it("lists archived items only when asked, and pages the fields and item values it was not sent in full", async () => {
    const item = (id: string, fieldValues: unknown) => ({
      id,
      type: "DRAFT_ISSUE",
      fieldValueByName: null,
      fieldValues,
      content: { id: `DI_${id}`, title: id, body: "" },
    });
    const { fn, calls } = fakeGql({
      GetProject: [
        {
          node: {
            id: "P1",
            number: 3,
            title: "Roadmap",
            url: "u",
            closed: false,
            owner: { login: "org" },
            field: null,
            fields: { pageInfo: { hasNextPage: true, endCursor: "f1" }, nodes: [{ id: "F1", name: "Notes", dataType: "TEXT" }] },
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                item("I1", {
                  pageInfo: { hasNextPage: true, endCursor: "v1" },
                  nodes: [{ text: "first", field: { id: "F1", name: "Notes", dataType: "TEXT" } }],
                }),
              ],
            },
          },
        },
      ],
      ProjectFields: [{ node: { fields: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "F2", name: "Due", dataType: "DATE" }] } } }],
      ItemFieldValues: [{ node: { fieldValues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ date: "2026-12-01", field: { id: "F3", name: "Start", dataType: "DATE" } }] } } }],
    });
    const project = await new ProjectGateway(fn).getProject("P1", "only");
    expect(calls[0]?.vars?.archivedStates).toEqual(["ARCHIVED"]);
    expect(calls.map((c) => c.op)).toEqual(["GetProject", "ProjectFields", "ItemFieldValues"]);
    expect(calls[1]?.vars).toEqual({ id: "P1", after: "f1" });
    expect(calls[2]?.vars).toEqual({ id: "I1", after: "v1" });
    expect(project.fields.map((f) => f.name)).toEqual(["Notes", "Due"]);
    expect(project.items[0]?.fields.map((f) => [f.name, f.value])).toEqual([
      ["Notes", "first"],
      ["Start", "2026-12-01"],
    ]);
  });

  it("maps multi-select values, labels, milestones and timestamps on items", async () => {
    const { fn } = fakeGql({
      GetItem: [
        {
          node: {
            id: "I5",
            type: "PULL_REQUEST",
            isArchived: true,
            createdAt: "2026-11-01T00:00:00Z",
            updatedAt: "2026-11-02T00:00:00Z",
            fieldValueByName: null,
            fieldValues: {
              nodes: [
                {
                  value: "API, Web",
                  options: [
                    { id: "a", name: "API" },
                    { id: "w", name: "Web" },
                  ],
                  field: { id: "FM", name: "Areas", dataType: "MULTI_SELECT" },
                },
              ],
            },
            content: {
              id: "PR_5",
              number: 5,
              title: "Ship",
              url: "u",
              prState: "MERGED",
              mergedAt: "2026-11-03T00:00:00Z",
              closedAt: "2026-11-03T00:00:00Z",
              repository: { nameWithOwner: "o/r" },
              labels: { nodes: [{ id: "L1", name: "bug", color: "d73a4a" }] },
              milestone: { number: 2, title: "v1" },
            },
            project: { id: "P1", title: "Roadmap", url: "u" },
          },
        },
      ],
    });
    const item = await new ProjectGateway(fn).getItem("I5");
    expect(item).toMatchObject({ isArchived: true, createdAt: "2026-11-01T00:00:00Z" });
    expect(item.fields[0]).toMatchObject({ value: "a,w", display: "API, Web", optionIds: ["a", "w"] });
    expect(item.content).toMatchObject({
      type: "PULL_REQUEST",
      state: "MERGED",
      mergedAt: "2026-11-03T00:00:00Z",
      labels: [{ id: "L1", name: "bug", color: "d73a4a" }],
      milestone: { number: 2, title: "v1" },
    });
  });

  it("finds a project with its owner, pages projects, and adds existing content by id", async () => {
    const summary = (n: number) => ({ id: `P${n}`, number: n, title: `Board ${n}`, url: "u", closed: false });
    const { fn, calls } = fakeGql({
      FindProjectDetail: [{ repositoryOwner: { projectV2: { ...summary(7), owner: { login: "org" } } } }, { repositoryOwner: { projectV2: null } }],
      ListProjects: [
        { repositoryOwner: { projectsV2: { pageInfo: { hasNextPage: true, endCursor: "p1" }, nodes: [summary(1)] } } },
        { repositoryOwner: { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [summary(2), summary(3)] } } },
      ],
      AddItemById: [{ addProjectV2ItemById: { item: draftRaw("I7", "x") } }, { addProjectV2ItemById: { item: null } }],
    });
    const gw = new ProjectGateway(fn);
    expect(await gw.findProject("org", 7)).toEqual({ ...summary(7), owner: "org" });
    await expect(gw.findProject("org", 8)).rejects.toThrow(/not found/);
    expect((await gw.listProjects("org")).map((p) => p.number)).toEqual([1, 2, 3]);
    expect(calls.filter((c) => c.op === "ListProjects").map((c) => c.vars?.after)).toEqual([null, "p1"]);
    expect(await gw.addItem("P1", "DI_7")).toMatchObject({ id: "I7" });
    await expect(gw.addItem("P1", "X")).rejects.toThrow(/not found/);
  });

  it("carries ProjectV2.public on the project (D48)", async () => {
    const node = (isPublic: boolean) => ({
      node: {
        id: "P1",
        number: 3,
        title: "Roadmap",
        url: "u",
        closed: false,
        public: isPublic,
        owner: { login: "org" },
        field: null,
        fields: { nodes: [] },
        items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
    });
    const { fn } = fakeGql({ GetProject: [node(true), node(false)] });
    const gw = new ProjectGateway(fn);
    expect((await gw.getProject("P1")).public).toBe(true);
    expect((await gw.getProject("P1")).public).toBe(false);
  });

  it("answers isPublic and viewerCanUpdate from ProjectV2, and refuses a node that is not a readable project", async () => {
    const { fn, calls } = fakeGql({
      ProjectAccess: [
        { node: { id: "P1", public: true, viewerCanUpdate: false } },
        { node: { id: "P1", public: false, viewerCanUpdate: true } },
        { node: {} },
        { node: null },
      ],
    });
    const gw = new ProjectGateway(fn);
    expect(await gw.isPublic("P1")).toBe(true);
    expect(await gw.viewerCanUpdate("P1")).toBe(true);
    expect(calls.map((c) => c.vars)).toEqual([{ id: "P1" }, { id: "P1" }]);
    await expect(gw.viewerCanUpdate("I_1")).rejects.toBeInstanceOf(NotFoundError);
    await expect(gw.isPublic("P_gone")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("reads a project's id, number, title and owner login, and refuses a node that is not a readable project", async () => {
    const { fn, calls } = fakeGql({
      GetProjectSummary: [
        { node: { id: "P1", number: 3, title: "Roadmap", owner: { __typename: "Organization", login: "acme" } } },
        { node: { id: "P2", number: 4, title: "Mine", owner: { __typename: "User", login: "mona" } } },
        { node: {} },
        { node: null },
        { node: { id: "P5", number: 5, title: "No owner", owner: {} } },
      ],
    });
    const gw = new ProjectGateway(fn);
    expect(await gw.getProjectSummary("P1")).toEqual({ id: "P1", number: 3, title: "Roadmap", owner: "acme" });
    expect(await gw.getProjectSummary("P2")).toEqual({ id: "P2", number: 4, title: "Mine", owner: "mona" });
    expect(calls.map((c) => c.vars)).toEqual([{ id: "P1" }, { id: "P2" }]);
    await expect(gw.getProjectSummary("I_1")).rejects.toBeInstanceOf(NotFoundError);
    await expect(gw.getProjectSummary("P_gone")).rejects.toBeInstanceOf(NotFoundError);
    await expect(gw.getProjectSummary("P5")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("reads only the fields, all pages, without any items", async () => {
    const { fn, calls } = fakeGql({
      ProjectFields: [
        { node: { fields: { pageInfo: { hasNextPage: true, endCursor: "f1" }, nodes: [{ id: "F1", name: "Status", dataType: "SINGLE_SELECT", options: [] }, {}] } } },
        { node: { fields: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "F2", name: "Points", dataType: "NUMBER" }] } } },
        { node: {} },
      ],
    });
    const gw = new ProjectGateway(fn);
    expect((await gw.getProjectFields("P1")).map((f) => f.id)).toEqual(["F1", "F2"]);
    expect(calls.map((c) => [c.op, c.vars?.after])).toEqual([
      ["ProjectFields", null],
      ["ProjectFields", "f1"],
    ]);
    await expect(gw.getProjectFields("I_1")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("returns completed iterations in full, so items in them keep their iteration", async () => {
    const { fn } = fakeGql({
      ProjectFields: [
        {
          node: {
            fields: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: "F_IT",
                  name: "Sprint",
                  dataType: "ITERATION",
                  configuration: {
                    completedIterations: [{ id: "it0", title: "Iteration 0", startDate: "2026-11-01", duration: 14 }],
                    iterations: [{ id: "it1", title: "Iteration 1", startDate: "2026-11-15", duration: 14 }],
                  },
                },
              ],
            },
          },
        },
      ],
    });
    const [field] = await new ProjectGateway(fn).getProjectFields("P1");
    expect(field?.iterations).toEqual([
      { id: "it0", title: "Iteration 0", startDate: "2026-11-01", duration: 14, completed: true },
      { id: "it1", title: "Iteration 1", startDate: "2026-11-15", duration: 14, completed: false },
    ]);
    // Sprint: an item in the completed iteration lands in its lane, not in "No iteration".
    const project: Project = {
      id: "P1",
      number: 1,
      title: "Board",
      url: "u",
      closed: false,
      public: false,
      owner: "org",
      status: null,
      fields: [field!],
      items: [
        {
          id: "I1",
          status: null,
          assignees: [],
          content: { type: "DRAFT_ISSUE", id: "D1", title: "Old work", body: "" },
          fields: [{ fieldId: "F_IT", name: "Sprint", dataType: "ITERATION", value: "it0", display: "Iteration 0" }],
        },
      ],
    };
    const buckets = iterationBuckets(project, { iterationFieldId: "F_IT", today: "2026-11-20" });
    expect(buckets.map((b) => [b.iterationId, b.items])).toEqual([
      ["it0", 1],
      ["it1", 0],
      [null, 0],
    ]);
  });
});

describe("access and gateway factories", () => {
  it("reads repository permission, and treats a null node as no access", async () => {
    const { fn } = fakeGql({
      // One answer per call, in call order: repositoryPermission(R1), canReadRepository(R1), canReadRepository(R2), repositoryPermission(R3).
      RepoViewerPermission: [
        { node: { id: "R1", viewerPermission: "READ" } },
        { node: { id: "R1", viewerPermission: "READ" } },
        { node: { id: "R2", viewerPermission: null } },
        { node: null },
      ],
    });
    const access = new AccessGateway(fn);
    expect(await access.repositoryPermission("R1")).toBe("READ");
    expect(await access.canReadRepository("R1")).toBe(true);
    expect(await access.canReadRepository("R2")).toBe(false);
    expect(await access.repositoryPermission("R3")).toBeNull();
  });

  it("treats GitHub's NOT_FOUND error for an unreadable or deleted repository node as no access", async () => {
    const notFound = vi.fn(async () => {
      throw new NotFoundError("GitHub resource");
    }) as unknown as GraphQLFn;
    const access = new AccessGateway(notFound);
    expect(await access.repositoryPermission("R_gone")).toBeNull();
    expect(await access.canReadRepository("R_gone")).toBe(false);
  });

  it("builds acting gateways with the write methods and REST", () => {
    const { fn } = fakeGql({});
    const { fn: rest } = fakeRest({});
    const gateways = createActingGateways({ gql: fn, rest });
    expect(gateways.rest).toBe(rest);
    expect(typeof gateways.projects.updateProject).toBe("function");
    expect(typeof gateways.repos.createLabel).toBe("function");
  });

  it("refuses mutations through read gateways before they reach GitHub", async () => {
    const { fn, calls } = fakeGql({});
    const reads = createReadGateways(fn);
    // The read view omits write methods in its type; cast to reach a write at runtime and prove the guard holds.
    const write = reads.projects as unknown as ProjectGateway;
    await expect(write.updateProject("P1", { title: "x" })).rejects.toBeInstanceOf(GraphQLWriteBlockedError);
    await expect(write.setStatus("P1", "I1", "F1", "o1")).rejects.toBeInstanceOf(GraphQLWriteBlockedError);
    expect(calls).toHaveLength(0);
  });
});
