// Planning routes (DESIGN.md 3.8 and 5.1): iteration field creation, sprint buckets and analytics.
// Every handler acts as the signed-in person (ADR 0003). Nothing is stored: each answer is computed
// from the project as GitHub returns it now (ADR 0001, D6). Cycle time starts when the item joined the
// board (D26).
import {
  cycleStats,
  iterationBuckets,
  throughputByWeek,
  wipByStatus,
  type CycleStats,
  type Project,
} from "@open-project/core";
import type { FastifyInstance } from "fastify";
import { fragments, gatewayFor, type ApiOptions } from "./shared";

/** Iteration bounds. The gateway refuses more than 50 iterations (core gateway.ts, VERIFY against GitHub). */
export const ITERATION_LIMITS = { minDays: 1, maxDays: 90, minCount: 1, maxCount: 50 } as const;
/** The longest analytics window, in days, counting both ends (DESIGN.md 5.1). */
export const MAX_WINDOW_DAYS = 366;

const DAY_MS = 86_400_000;

/**
 * The ITERATION body (DESIGN.md 5.1). Exported so the general POST /api/projects/:id/fields route can
 * use the same bounds for its ITERATION branch.
 */
export const iterationFieldBodySchema = {
  type: "object",
  required: ["name", "startDate", "durationDays", "count"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 50, pattern: "\\S" },
    startDate: fragments.ymd,
    durationDays: { type: "integer", minimum: ITERATION_LIMITS.minDays, maximum: ITERATION_LIMITS.maxDays },
    count: { type: "integer", minimum: ITERATION_LIMITS.minCount, maximum: ITERATION_LIMITS.maxCount },
  },
} as const;

/** True when `ymd` (already YYYY-MM-DD shaped) names a real calendar date, so 2026-02-30 is refused. */
export function isRealDate(ymd: string): boolean {
  const ms = Date.parse(`${ymd}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === ymd;
}

function addDaysIso(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS).toISOString();
}

export interface AnalyticsResult {
  /** Closed issues and merged pull requests per week (Monday start, UTC). */
  throughput: { weekStart: string; count: number; issues: number; pulls: number }[];
  /** From joining the board (ProjectV2Item.createdAt) to closed or merged, for items that ended in the window. */
  cycleTime: CycleStats;
  /** Items on the board now (archived items left out), by Status. */
  wip: { status: string; count: number }[];
  /** Items that ended in the window but joined the board after they ended, left out of cycleTime. */
  addedAfterEnd: number;
}

/**
 * Analytics from the current state of one board. `project` must include archived items, because the
 * built-in workflow archives closed items and they still count as throughput. The window is
 * [since 00:00 UTC, until + 1 day 00:00 UTC).
 */
export function analyticsFor(project: Project, since: string, until: string): AnalyticsResult {
  const from = `${since}T00:00:00.000Z`;
  const to = addDaysIso(until, 1);
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  const issues: string[] = [];
  const pulls: string[] = [];
  const samples: { startedAt: string; endedAt: string }[] = [];
  let addedAfterEnd = 0;

  for (const item of project.items) {
    const c = item.content;
    let endedAt: string | null = null;
    if (c.type === "ISSUE" && c.state === "CLOSED" && c.closedAt) endedAt = c.closedAt;
    if (c.type === "PULL_REQUEST" && c.mergedAt) endedAt = c.mergedAt;
    if (!endedAt) continue;
    const endMs = Date.parse(endedAt);
    if (!(endMs >= fromMs && endMs < toMs)) continue;
    (c.type === "ISSUE" ? issues : pulls).push(endedAt);
    if (item.createdAt) {
      if (Date.parse(item.createdAt) > endMs) addedAfterEnd += 1;
      else samples.push({ startedAt: item.createdAt, endedAt });
    }
  }

  const all = throughputByWeek([...issues, ...pulls], from, to);
  const byIssue = throughputByWeek(issues, from, to);
  const byPull = throughputByWeek(pulls, from, to);
  const throughput = all.map((w, i) => ({ ...w, issues: byIssue[i]?.count ?? 0, pulls: byPull[i]?.count ?? 0 }));
  const current = { ...project, items: project.items.filter((i) => !i.isArchived) };
  return { throughput, cycleTime: cycleStats(samples), wip: wipByStatus(current), addedAfterEnd };
}

/** Planning routes: iterations, sprint buckets and analytics (DESIGN.md 5.1). */
export async function planningRoutes(app: FastifyInstance, opts: ApiOptions) {
  const gw = (githubId: number | null) => gatewayFor(opts, githubId);
  const params = { type: "object", required: ["id"], properties: { id: fragments.node } } as const;

  /**
   * Creates an ITERATION field. The gateway generates `count` iterations of `durationDays` days from
   * `startDate` and sends ProjectV2IterationFieldConfigurationInput (schema:26430-26439).
   */
  app.post<{ Params: { id: string }; Body: { name: string; startDate: string; durationDays: number; count: number } }>(
    "/api/projects/:id/iteration-fields",
    { schema: { params, body: iterationFieldBodySchema } },
    async (req, reply) => {
      const { name, startDate, durationDays, count } = req.body;
      if (!isRealDate(startDate)) return reply.code(400).send({ error: "startDate must be a real date in YYYY-MM-DD form" });
      const field = await (await gw(req.githubId)).createField(req.params.id, {
        name: name.trim(),
        dataType: "ITERATION",
        startDate,
        durationDays,
        count,
      });
      return reply.code(201).send(field);
    },
  );

  /** Item counts and estimate totals per iteration, plus the unscheduled bucket. */
  app.get<{ Params: { id: string }; Querystring: { iterationFieldId: string; estimateFieldId?: string } }>(
    "/api/projects/:id/planning",
    {
      schema: {
        params,
        querystring: {
          type: "object",
          required: ["iterationFieldId"],
          properties: { iterationFieldId: fragments.node, estimateFieldId: fragments.node },
        },
      },
    },
    async (req, reply) => {
      const { iterationFieldId, estimateFieldId } = req.query;
      const project = await (await gw(req.githubId)).getProject(req.params.id);
      const iteration = project.fields.find((f) => f.id === iterationFieldId);
      if (!iteration || iteration.dataType !== "ITERATION") return reply.code(404).send({ error: "Iteration field not found in this project" });
      if (estimateFieldId) {
        const estimate = project.fields.find((f) => f.id === estimateFieldId);
        if (!estimate || estimate.dataType !== "NUMBER") return reply.code(404).send({ error: "Number field not found in this project" });
      }
      const today = new Date().toISOString().slice(0, 10);
      return { buckets: iterationBuckets(project, { iterationFieldId, estimateFieldId: estimateFieldId ?? null, today }) };
    },
  );

  /** Throughput, cycle time and work in progress for a window of at most 366 days (D6, D26). */
  app.get<{ Params: { id: string }; Querystring: { since: string; until: string } }>(
    "/api/projects/:id/analytics",
    {
      schema: {
        params,
        querystring: { type: "object", required: ["since", "until"], properties: { since: fragments.ymd, until: fragments.ymd } },
      },
    },
    async (req, reply) => {
      const { since, until } = req.query;
      if (!isRealDate(since) || !isRealDate(until)) return reply.code(400).send({ error: "since and until must be real dates in YYYY-MM-DD form" });
      if (until < since) return reply.code(400).send({ error: "until must be on or after since" });
      const days = (Date.parse(until) - Date.parse(since)) / DAY_MS + 1;
      if (days > MAX_WINDOW_DAYS) return reply.code(400).send({ error: `The window is at most ${MAX_WINDOW_DAYS} days` });
      const project = await (await gw(req.githubId)).getProject(req.params.id, "include");
      return analyticsFor(project, since, until);
    },
  );
}
