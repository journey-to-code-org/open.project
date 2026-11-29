// Standup and report text: public repositories only (D31), clipped at 2,000 characters, nothing when nothing is public.
import type { ActingGateways, Project, ProjectItem } from "@open-project/core";
import { describe, expect, it, vi } from "vitest";
import { buildReport, buildStandup } from "./standup";
import { draftItem, fixtureProject, issueItem } from "./test-support";
import { pullDetail } from "./test-fixtures";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const recent = (i: ProjectItem): ProjectItem => ({ ...i, updatedAt: "2026-11-29T08:00:00Z" });

function gw(project: Project, visibility: Record<string, "PUBLIC" | "PRIVATE">, pulls = [pullDetail()]) {
  return {
    projects: { getProject: vi.fn(async () => project) },
    repos: {
      getRepo: vi.fn(async (owner: string, name: string) => ({ id: `R_${name}`, nameWithOwner: `${owner}/${name}`, visibility: visibility[`${owner}/${name}`] ?? "PRIVATE" })),
    },
    pulls: { list: vi.fn(async () => ({ items: pulls, nextCursor: null })) },
  } as unknown as ActingGateways & { pulls: { list: ReturnType<typeof vi.fn> } };
}

describe("buildStandup", () => {
  it("lists recent public items by status and omits private repositories entirely", async () => {
    const project = fixtureProject([recent(issueItem("I1", "o/pub", 1, "Public work")), recent(issueItem("I2", "o/secret", 2, "Secret work"))]);
    const text = await buildStandup(gw(project, { "o/pub": "PUBLIC" }), { projectId: "P1", repos: [], now: NOW });
    expect(text).toContain("Public work");
    expect(text).not.toContain("Secret work");
    expect(text).not.toContain("o/secret");
  });

  it("produces nothing at all when only private repositories are in scope", async () => {
    const project = fixtureProject([recent(issueItem("I2", "o/secret", 2, "Secret work")), draftItem("I3", "Draft plan")]);
    const g = gw(project, {});
    expect(await buildStandup(g, { projectId: "P1", repos: [{ repositoryFullName: "o/secret", repositoryNodeId: "R_secret" }], now: NOW })).toBeNull();
    expect(g.pulls.list).not.toHaveBeenCalled();
  });

  it("leaves out items not updated in the last 24 hours", async () => {
    const old = { ...issueItem("I1", "o/pub", 1, "Old work"), updatedAt: "2026-11-27T08:00:00Z" };
    const text = await buildStandup(gw(fixtureProject([old]), { "o/pub": "PUBLIC" }), { projectId: "P1", repos: [], now: NOW });
    expect(text).not.toContain("Old work");
    expect(text).toContain("Nothing changed");
  });

  it("lists pull requests awaiting review in public mapped repositories", async () => {
    const g = gw(fixtureProject([]), { "o/r": "PUBLIC" }, [pullDetail(), pullDetail({ number: 6, title: "Draft one", isDraft: true }), pullDetail({ number: 7, title: "Approved", reviewDecision: "APPROVED" })]);
    const text = await buildStandup(g, { projectId: null, repos: [{ repositoryFullName: "o/r", repositoryNodeId: "R_r" }], now: NOW });
    expect(text).toContain("o/r#5");
    expect(text).not.toContain("Draft one");
    expect(text).not.toContain("Approved");
  });

  it("skips a mapped repository whose node id no longer matches", async () => {
    const g = gw(fixtureProject([]), { "o/r": "PUBLIC" });
    expect(await buildStandup(g, { projectId: null, repos: [{ repositoryFullName: "o/r", repositoryNodeId: "R_other" }], now: NOW })).toBeNull();
  });

  it("is clipped at 2,000 characters", async () => {
    const items = Array.from({ length: 200 }, (_, k) => ({ ...recent(issueItem(`I${k}`, "o/pub", k + 1, "x".repeat(150))), status: { id: `s${k}`, name: `Status ${k}` } }));
    const text = await buildStandup(gw(fixtureProject(items), { "o/pub": "PUBLIC" }), { projectId: "P1", repos: [], now: NOW });
    expect(text!.length).toBeLessThanOrEqual(2000);
    expect(text!.endsWith("…")).toBe(true);
  });

  it("escapes @everyone in titles", async () => {
    const text = await buildStandup(gw(fixtureProject([recent(issueItem("I1", "o/pub", 1, "@everyone look"))]), { "o/pub": "PUBLIC" }), { projectId: "P1", repos: [], now: NOW });
    expect(text).not.toContain("@everyone");
  });
});

describe("buildReport", () => {
  it("counts public items by status and shows the current iteration", async () => {
    const project: Project = {
      ...fixtureProject([
        { ...issueItem("I1", "o/pub", 1, "a"), fields: [{ fieldId: "IT", name: "Sprint", dataType: "ITERATION", value: "it2", display: "Sprint 2" }] },
        { ...issueItem("I2", "o/pub", 2, "b", "CLOSED"), fields: [{ fieldId: "IT", name: "Sprint", dataType: "ITERATION", value: "it2", display: "Sprint 2" }] },
        issueItem("I3", "o/secret", 3, "c"),
      ]),
      fields: [
        {
          id: "IT",
          name: "Sprint",
          dataType: "ITERATION",
          iterations: [
            { id: "it1", title: "Sprint 1", startDate: "2026-11-09", duration: 14 },
            { id: "it2", title: "Sprint 2", startDate: "2026-11-23", duration: 14 },
          ],
        },
      ],
    };
    const text = await buildReport(gw(project, { "o/pub": "PUBLIC" }), { projectId: "P1", today: "2026-11-29" });
    expect(text).toContain("Todo: 2");
    expect(text).toContain("Sprint 2: day 7 of 14; 1 of 2 items closed");
  });

  it("produces nothing when the project shows no public items", async () => {
    expect(await buildReport(gw(fixtureProject([issueItem("I3", "o/secret", 3, "c")]), {}), { projectId: "P1", today: "2026-11-29" })).toBeNull();
  });
});
