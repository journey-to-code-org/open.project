import { describe, expect, it, vi } from "vitest";
import { ProjectGateway, toBoard } from "./gateway";
import type { GraphQLFn } from "./types";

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
              content: { id: "IS1", number: 7, title: "Ship it", url: "u", state: "OPEN", repository: { nameWithOwner: "org/app" } },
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

  it("rejects malformed repo names before calling GitHub", async () => {
    const { fn } = fakeGql({});
    await expect(new ProjectGateway(fn).promoteDraft("I9", "just-a-name")).rejects.toThrow(/owner\/name/);
  });
});
