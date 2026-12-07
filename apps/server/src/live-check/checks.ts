// Live checks against a sandbox (docs/live-checks.md): the GitHub GraphQL items on the go-live list (LV2, LV8, LV22)
// that no test with fakes can answer. They run through the product's own gateways, as the token's owner, so a pass
// means the code that ships works against GitHub, not a copy of it.
//
// Safety: reads run by default. Writes need --write, and run only in a throwaway project the run creates and deletes,
// on a sandbox repository named on the command line. potomac-hq, and any repository whose REPO_GATES entry denies
// automation or writes, is refused before anything is read (docs/privacy-and-visibility.md, rule 29).
import type { ActingGateways, GraphQLFn, RepoGateConfig } from "@open-project/core";

function addDaysTo(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface LiveTarget {
  /** The sandbox organisation or user that owns the throwaway project. */
  owner: string;
  /** owner/name of a sandbox repository for issue and pull request checks. */
  repo: string;
  /** A pull request number in `repo` whose labels and milestone may be changed and put back (D46). */
  pull: number | null;
  write: boolean;
}

export type Outcome = "pass" | "fail" | "skip" | "note";

export interface CheckResult {
  id: string;
  title: string;
  outcome: Outcome;
  detail: string;
}

export class UnsafeTargetError extends Error {}

/** Refuses potomac-hq and any repository whose gates deny automation or writes, by owner or by repository. */
export function assertSandbox(target: Pick<LiveTarget, "owner" | "repo">, gates: RepoGateConfig[]): void {
  const repo = target.repo.toLowerCase();
  if (!/^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/.test(repo)) throw new UnsafeTargetError(`--repo must be owner/name, got "${target.repo}"`);
  if (!/^[a-z0-9-]{1,39}$/i.test(target.owner)) throw new UnsafeTargetError(`--owner must be a login, got "${target.owner}"`);
  if (/potomac/i.test(repo) || /potomac/i.test(target.owner)) {
    throw new UnsafeTargetError("Live checks never run against Potomac repositories or organisations. Use a sandbox.");
  }
  const gate = gates.find((g) => g.repository.toLowerCase() === repo);
  if (gate && (gate.denyAutomation || gate.denyWrites.length > 0)) {
    throw new UnsafeTargetError(`${target.repo} has REPO_GATES write denials. Use a sandbox repository instead.`);
  }
}

// ---- GraphQL the product does not have: the throwaway project, and a probe that bypasses the iteration planner ----

export const LIVE_OWNER_ID = /* GraphQL */ `
  query LiveOwnerId($login: String!) {
    repositoryOwner(login: $login) {
      id
    }
  }
`;

export const LIVE_CREATE_PROJECT = /* GraphQL */ `
  mutation LiveCreateProject($ownerId: ID!, $title: String!) {
    createProjectV2(input: { ownerId: $ownerId, title: $title }) {
      projectV2 {
        id
        number
      }
    }
  }
`;

export const LIVE_DELETE_PROJECT = /* GraphQL */ `
  mutation LiveDeleteProject($projectId: ID!) {
    deleteProjectV2(input: { projectId: $projectId }) {
      projectV2 {
        id
      }
    }
  }
`;

/** Sends an iteration configuration as given, so the run can see whether GitHub itself accepts overlapping iterations. */
export const LIVE_RAW_ITERATIONS = /* GraphQL */ `
  mutation LiveRawIterations($fieldId: ID!, $iterationConfiguration: ProjectV2IterationFieldConfigurationInput!) {
    updateProjectV2Field(input: { fieldId: $fieldId, iterationConfiguration: $iterationConfiguration }) {
      projectV2Field {
        ... on ProjectV2FieldCommon {
          id
        }
      }
    }
  }
`;

export interface LiveDeps {
  gw: ActingGateways;
  gql: GraphQLFn;
  /** The token owner's login, for the intake marker search. */
  login: string;
  now: () => Date;
  log?: (line: string) => void;
}

type Check = { id: string; title: string; write: boolean; run: (ctx: RunContext) => Promise<Omit<CheckResult, "id" | "title">> };

interface RunContext extends LiveDeps {
  target: LiveTarget;
  /** The throwaway project, made by the first write check. */
  project: { id: string; number: number } | null;
  cleanup: (() => Promise<void>)[];
}

const pass = (detail: string) => ({ outcome: "pass" as const, detail });
const fail = (detail: string) => ({ outcome: "fail" as const, detail });
const skip = (detail: string) => ({ outcome: "skip" as const, detail });

function splitRepo(repo: string): [string, string] {
  const [o, n] = repo.split("/");
  return [o!, n!];
}

async function itemOption(ctx: RunContext, itemId: string, fieldId: string): Promise<string | null> {
  const p = await ctx.gw.projects.getProject(ctx.project!.id);
  const v = p.items.find((i) => i.id === itemId)?.fields.find((f) => f.fieldId === fieldId);
  return v ? (v.value as string | null) : null;
}

export const CHECKS: Check[] = [
  {
    id: "LV8",
    title: "Read the owner's Projects V2 boards as the token's owner",
    write: false,
    async run(ctx) {
      const projects = await ctx.gw.projects.listProjects(ctx.target.owner);
      if (projects.length === 0) return skip(`${ctx.target.owner} has no projects this token can read`);
      const p = await ctx.gw.projects.getProject(projects[0]!.id);
      return pass(`${projects.length} projects; #${p.number} has ${p.items.length} items and ${p.fields.length} fields`);
    },
  },
  {
    id: "LV2-repo",
    title: "Read the sandbox repository, its labels and milestones (paged)",
    write: false,
    async run(ctx) {
      const [o, n] = splitRepo(ctx.target.repo);
      const repo = await ctx.gw.repos.getRepo(o, n);
      const [labels, milestones] = await Promise.all([ctx.gw.repos.listLabels(repo.id), ctx.gw.repos.listMilestones(o, n, "ALL", 500)]);
      return pass(`${repo.nameWithOwner} is ${repo.visibility}; ${labels.length} labels, ${milestones.length} milestones`);
    },
  },
  {
    id: "LV14-actions-app",
    title: "The GitHub Actions app id behind check runs (REPO_GATES checkAppId, default 15368)",
    write: false,
    async run(ctx) {
      if (ctx.target.pull === null) return skip("pass --pull NUMBER of a pull request that ran a GitHub Actions workflow");
      const [o, n] = splitRepo(ctx.target.repo);
      const pull = await ctx.gw.pulls.get(o, n, ctx.target.pull);
      const apps = [...new Set(pull.checks.checks.filter((c) => c.kind === "CHECK_RUN" && c.appId !== null).map((c) => c.appId))];
      if (apps.length === 0) return skip("the pull request has no check runs with an app id");
      return apps.includes(15368)
        ? pass(`check runs come from app ${apps.join(", ")}; 15368 is among them`)
        : fail(`check runs come from app ${apps.join(", ")}, not 15368: set checkAppId in REPO_GATES to the Actions app's id`);
    },
  },
  {
    id: "LV22-options",
    title: "Editing options keeps item values when ids are sent, and clears a removed option (D21)",
    write: true,
    async run(ctx) {
      const p = ctx.project!;
      const field = await ctx.gw.projects.createField(p.id, {
        name: "Live priority",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "High", color: "RED" },
          { name: "Low", color: "GRAY" },
        ],
      });
      const fresh = await ctx.gw.projects.getFieldForEdit(p.id, field.id);
      const [high, low] = fresh.options!;
      const a = await ctx.gw.projects.createDraft(p.id, "Live check A");
      const b = await ctx.gw.projects.createDraft(p.id, "Live check B");
      await ctx.gw.projects.setFieldValue(p.id, a.id, field.id, { singleSelectOptionId: high!.id });
      await ctx.gw.projects.setFieldValue(p.id, b.id, field.id, { singleSelectOptionId: low!.id });

      await ctx.gw.projects.updateFieldOptions(p.id, field.id, {
        options: [
          { id: high!.id, name: "Urgent", color: "RED" },
          { id: low!.id, name: "Low", color: "GRAY" },
          { name: "Medium", color: "YELLOW" },
        ],
        expectedOptionIds: [high!.id, low!.id],
        removeOptionIds: [],
      });
      const afterRename = await itemOption(ctx, a.id, field.id);
      if (afterRename !== high!.id) return fail(`renaming with the id sent changed item A's value from ${high!.id} to ${afterRename}`);

      const now = await ctx.gw.projects.getFieldForEdit(p.id, field.id);
      await ctx.gw.projects.updateFieldOptions(p.id, field.id, {
        options: now.options!.filter((o) => o.id !== low!.id).map((o) => ({ id: o.id, name: o.name, color: o.color })),
        expectedOptionIds: now.options!.map((o) => o.id),
        removeOptionIds: [low!.id],
      });
      const bAfter = await itemOption(ctx, b.id, field.id);
      const aAfter = await itemOption(ctx, a.id, field.id);
      if (aAfter !== high!.id) return fail(`removing another option changed item A's value to ${aAfter}`);
      return bAfter === null ? pass("ids keep values through a rename and an added option; a removed option is cleared") : fail(`item B still has ${bAfter}`);
    },
  },
  {
    id: "LV22-iterations",
    title: "Editing iterations keeps item values; does GitHub accept overlapping iterations? (D47)",
    write: true,
    async run(ctx) {
      const p = ctx.project!;
      const start = ctx.now().toISOString().slice(0, 10);
      const field = await ctx.gw.projects.createField(p.id, { name: "Live sprint", dataType: "ITERATION", startDate: start, durationDays: 7, count: 2 });
      const fresh = await ctx.gw.projects.getFieldForEdit(p.id, field.id);
      const active = fresh.iterations!.filter((i) => !i.completed);
      const item = await ctx.gw.projects.createDraft(p.id, "Live check sprint item");
      await ctx.gw.projects.setFieldValue(p.id, item.id, field.id, { iterationId: active[0]!.id });

      const last = active[active.length - 1]!;
      await ctx.gw.projects.updateFieldIterations(p.id, field.id, {
        iterations: [...active.map((i) => ({ id: i.id, title: i.title, startDate: i.startDate, duration: i.duration })), { title: "Live extra", startDate: addDaysTo(last.startDate, last.duration), duration: 7 }],
        expectedIterationIds: fresh.iterations!.map((i) => i.id),
        removeIterationIds: [],
      });
      const kept = await itemOption(ctx, item.id, field.id);
      const after = await ctx.gw.projects.getFieldForEdit(p.id, field.id);
      const ids = after.iterations!.map((i) => i.id);
      if (!active.every((i) => ids.includes(i.id))) return fail("an iteration sent with its id came back with a different id");

      // The probe: an iteration starting inside another. The server refuses this; GitHub's own answer is recorded.
      let overlap: string;
      try {
        const its = after.iterations!.map((i) => ({ id: i.id, title: i.title, startDate: i.startDate, duration: i.duration }));
        await ctx.gql(LIVE_RAW_ITERATIONS, {
          fieldId: field.id,
          iterationConfiguration: { startDate: its[0]!.startDate, duration: 7, iterations: [...its, { title: "Overlap probe", startDate: addDaysTo(its[0]!.startDate, 2), duration: 7 }] },
        });
        overlap = "GitHub ACCEPTS overlapping iterations (the server still refuses them)";
      } catch (err) {
        overlap = `GitHub REFUSES overlapping iterations: ${(err as Error).message.slice(0, 160)}`;
      }
      if (kept === null) return fail(`item lost its iteration value after the edit. ${overlap}`);
      return { outcome: "pass", detail: `ids and the item's value survive an added iteration. ${overlap}` };
    },
  },
  {
    id: "LV22-pull-meta",
    title: "Labels and milestone on a pull request, then put back (D46)",
    write: true,
    async run(ctx) {
      if (ctx.target.pull === null) return skip("pass --pull NUMBER to run this on a sandbox pull request");
      const [o, n] = splitRepo(ctx.target.repo);
      const pull = await ctx.gw.pulls.get(o, n, ctx.target.pull);
      const repo = await ctx.gw.repos.getRepo(o, n);
      const [labels, milestones] = await Promise.all([ctx.gw.repos.listLabels(repo.id), ctx.gw.repos.listMilestones(o, n, "ALL", 500)]);
      const before = { labelIds: pull.labels.map((l) => l.id), milestoneId: milestones.find((m) => m.number === pull.milestone?.number)?.id ?? null };
      const extra = labels.find((l) => !before.labelIds.includes(l.id));
      const otherMilestone = milestones.find((m) => m.state === "OPEN" && m.id !== before.milestoneId);
      if (!extra && !otherMilestone) return skip("the repository needs a label or an open milestone the pull request does not have");
      ctx.cleanup.push(() => ctx.gw.pulls.updateMeta(pull.id, before));
      await ctx.gw.pulls.updateMeta(pull.id, {
        ...(extra ? { labelIds: [...before.labelIds, extra.id] } : {}),
        ...(otherMilestone ? { milestoneId: otherMilestone.id } : {}),
      });
      const changed = await ctx.gw.pulls.get(o, n, ctx.target.pull);
      const labelOk = !extra || changed.labels.some((l) => l.id === extra.id);
      const milestoneOk = !otherMilestone || changed.milestone?.number === otherMilestone.number;
      return labelOk && milestoneOk ? pass("updatePullRequest set the label and milestone; they are put back at the end") : fail(`label applied: ${labelOk}, milestone applied: ${milestoneOk}`);
    },
  },
  {
    id: "LV22-intake-marker",
    title: "An issue with an intake marker is found by the resend search, then closed",
    write: true,
    async run(ctx) {
      const [o, n] = splitRepo(ctx.target.repo);
      const repo = await ctx.gw.repos.getRepo(o, n);
      const marker = `<!-- open-project-request live${Date.now().toString(16)} -->`;
      const since = new Date(ctx.now().getTime() - 60_000).toISOString();
      const issue = await ctx.gw.issues.create(repo.id, { title: "open.project live check (closes itself)", body: `Made by npm run live-check.\n\n${marker}` });
      ctx.cleanup.push(() => ctx.gw.issues.update(issue.id, { state: "CLOSED" }));
      // GitHub's issue list may lag a moment behind the create.
      for (let attempt = 0; attempt < 5; attempt++) {
        const found = await ctx.gw.issues.findCreatedWithMarker(o, n, ctx.login, since, marker);
        if (found?.number === issue.number) return pass(`found #${issue.number} by its marker on attempt ${attempt + 1}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
      return fail(`#${issue.number} was not found by its marker within 10 seconds`);
    },
  },
];

/** Runs the checks in order. Writes run in one throwaway project, deleted at the end even after a failure. */
export async function runLiveChecks(deps: LiveDeps, target: LiveTarget, gates: RepoGateConfig[]): Promise<CheckResult[]> {
  assertSandbox(target, gates);
  const log = deps.log ?? (() => {});
  const ctx: RunContext = { ...deps, target, project: null, cleanup: [] };
  const results: CheckResult[] = [];
  try {
    for (const check of CHECKS) {
      if (check.write && !target.write) {
        results.push({ id: check.id, title: check.title, outcome: "skip", detail: "a write check: run with --write" });
        continue;
      }
      if (check.write && !ctx.project) {
        const owner = await deps.gql<{ repositoryOwner: { id: string } | null }>(LIVE_OWNER_ID, { login: target.owner });
        if (!owner.repositoryOwner) throw new UnsafeTargetError(`Owner ${target.owner} not found`);
        const made = await deps.gql<{ createProjectV2: { projectV2: { id: string; number: number } } }>(LIVE_CREATE_PROJECT, {
          ownerId: owner.repositoryOwner.id,
          title: `open.project live check ${deps.now().toISOString()}`,
        });
        ctx.project = made.createProjectV2.projectV2;
        log(`made throwaway project #${ctx.project.number}`);
      }
      log(`${check.id}: ${check.title}`);
      try {
        results.push({ id: check.id, title: check.title, ...(await check.run(ctx)) });
      } catch (err) {
        results.push({ id: check.id, title: check.title, outcome: "fail", detail: (err as Error).message.slice(0, 300) });
      }
    }
  } finally {
    for (const undo of ctx.cleanup.reverse()) await undo().catch((err: Error) => log(`cleanup failed: ${err.message}`));
    if (ctx.project) {
      await deps.gql(LIVE_DELETE_PROJECT, { projectId: ctx.project.id }).then(
        () => log(`deleted throwaway project #${ctx.project!.number}`),
        (err: Error) => log(`could not delete throwaway project #${ctx.project!.number}: ${err.message}`),
      );
    }
  }
  return results;
}

export function formatResults(results: CheckResult[]): string {
  const mark: Record<Outcome, string> = { pass: "PASS", fail: "FAIL", skip: "SKIP", note: "NOTE" };
  return results.map((r) => `${mark[r.outcome].padEnd(4)}  ${r.id.padEnd(20)} ${r.title}\n      ${r.detail}`).join("\n");
}
