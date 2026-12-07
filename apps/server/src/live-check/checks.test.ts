import { readFileSync } from "node:fs";
import type { ActingGateways, GraphQLFn, RepoGateConfig } from "@open-project/core";
import { buildSchema, parse, validate } from "graphql";
import { describe, expect, it, vi } from "vitest";
import { assertSandbox, CHECKS, LIVE_CREATE_PROJECT, LIVE_DELETE_PROJECT, LIVE_OWNER_ID, LIVE_RAW_ITERATIONS, runLiveChecks, UnsafeTargetError } from "./checks";

const schema = buildSchema(readFileSync(new URL("../../../../packages/core/schema/github.graphql", import.meta.url), "utf8"));

const gate = (repository: string, over: Partial<RepoGateConfig> = {}): RepoGateConfig => ({
  repository,
  stagingBranch: "staging",
  mainBranch: "main",
  requiredChecks: [],
  changelogFile: null,
  versionFile: null,
  dependabotExempt: false,
  checkAppId: 15368,
  mainMergers: [],
  denyWrites: [],
  denyAutomation: false,
  ...over,
});

describe("assertSandbox", () => {
  it("refuses Potomac repositories and organisations, in any case", () => {
    expect(() => assertSandbox({ owner: "Potomac-Solutions", repo: "Potomac-Solutions/potomac-hq" }, [])).toThrow(UnsafeTargetError);
    expect(() => assertSandbox({ owner: "sandbox-org", repo: "someone/POTOMAC-hq" }, [])).toThrow(UnsafeTargetError);
  });

  it("refuses a repository whose gates deny automation or writes", () => {
    expect(() => assertSandbox({ owner: "acme", repo: "acme/web" }, [gate("acme/web", { denyAutomation: true })])).toThrow(/REPO_GATES/);
    expect(() => assertSandbox({ owner: "acme", repo: "acme/web" }, [gate("Acme/Web", { denyWrites: ["labels"] })])).toThrow(/REPO_GATES/);
    expect(() => assertSandbox({ owner: "acme", repo: "acme/web" }, [gate("acme/web")])).not.toThrow();
  });

  it("refuses malformed names", () => {
    expect(() => assertSandbox({ owner: "acme", repo: "acme" }, [])).toThrow(/owner\/name/);
    expect(() => assertSandbox({ owner: "a b", repo: "acme/web" }, [])).toThrow(/login/);
  });
});

describe("live-check GraphQL", () => {
  for (const [name, doc] of Object.entries({ LIVE_OWNER_ID, LIVE_CREATE_PROJECT, LIVE_DELETE_PROJECT, LIVE_RAW_ITERATIONS })) {
    it(`${name} validates against the vendored schema`, () => {
      expect(validate(schema, parse(doc)).map((e) => e.message)).toEqual([]);
    });
  }
});

describe("runLiveChecks", () => {
  function fakes() {
    const ops: string[] = [];
    const gql = vi.fn(async (query: string) => {
      const op = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "?";
      ops.push(op);
      if (op === "LiveOwnerId") return { repositoryOwner: { id: "O_1" } };
      if (op === "LiveCreateProject") return { createProjectV2: { projectV2: { id: "PVT_tmp", number: 99 } } };
      if (op === "LiveDeleteProject") return { deleteProjectV2: { projectV2: { id: "PVT_tmp" } } };
      throw new Error(`unexpected ${op}`);
    }) as unknown as GraphQLFn;
    const gw = {
      projects: {
        listProjects: vi.fn(async () => [{ id: "P1", number: 1, title: "Roadmap", url: "u", closed: false }]),
        getProject: vi.fn(async () => ({ number: 1, items: [], fields: [] })),
        // Every write check fails at its first write, so the run must still delete the throwaway project.
        createField: vi.fn(async () => {
          throw new Error("Resource not accessible");
        }),
        createDraft: vi.fn(),
      },
      repos: {
        getRepo: vi.fn(async () => ({ id: "R_1", nameWithOwner: "sandbox/web", visibility: "PRIVATE" })),
        listLabels: vi.fn(async () => []),
        listMilestones: vi.fn(async () => []),
      },
      issues: { create: vi.fn(async () => Promise.reject(new Error("no"))) },
      pulls: {},
    } as unknown as ActingGateways;
    return { ops, gql, gw };
  }

  it("reads only without --write, and never makes a project", async () => {
    const { ops, gql, gw } = fakes();
    const results = await runLiveChecks({ gw, gql, login: "me", now: () => new Date("2026-12-07T00:00:00Z") }, { owner: "sandbox", repo: "sandbox/web", pull: null, write: false }, []);
    expect(results.filter((r) => r.outcome === "pass").map((r) => r.id)).toEqual(["LV8", "LV2-repo"]);
    // Every write check, and the read that needs --pull.
    expect(results.filter((r) => r.outcome === "skip")).toHaveLength(CHECKS.filter((c) => c.write).length + 1);
    expect(ops).toEqual([]);
  });

  it("with --write, makes one throwaway project and deletes it even when every write check fails", async () => {
    const { ops, gql, gw } = fakes();
    const results = await runLiveChecks({ gw, gql, login: "me", now: () => new Date("2026-12-07T00:00:00Z") }, { owner: "sandbox", repo: "sandbox/web", pull: null, write: true }, []);
    expect(ops).toEqual(["LiveOwnerId", "LiveCreateProject", "LiveDeleteProject"]);
    expect(results.find((r) => r.id === "LV22-options")).toMatchObject({ outcome: "fail", detail: "Resource not accessible" });
    expect(results.find((r) => r.id === "LV22-pull-meta")).toMatchObject({ outcome: "skip" });
  });

  it("refuses an unsafe target before any call", async () => {
    const { ops, gql, gw } = fakes();
    await expect(runLiveChecks({ gw, gql, login: "me", now: () => new Date() }, { owner: "Potomac-Solutions", repo: "Potomac-Solutions/potomac-hq", pull: null, write: true }, [])).rejects.toThrow(UnsafeTargetError);
    expect(ops).toEqual([]);
    expect(gw.projects.listProjects).not.toHaveBeenCalled();
  });
});
