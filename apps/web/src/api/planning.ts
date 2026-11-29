import type { CycleStats, IterationBucket, ProjectField } from "@open-project/core";
import { path, request } from "./client";

// WP-WEB-PLANNING. Each call acts as the signed-in person; the server computes from GitHub's current state.

/** GET /api/projects/:id/planning: item counts and estimate totals per iteration, plus unscheduled. */
export function planning(
  projectId: string,
  opts: { iterationFieldId: string; estimateFieldId?: string | null },
): Promise<{ buckets: IterationBucket[] }> {
  const query = new URLSearchParams({ iterationFieldId: opts.iterationFieldId });
  if (opts.estimateFieldId) query.set("estimateFieldId", opts.estimateFieldId);
  return request("GET", `${path("/api/projects/:id/planning", { id: projectId })}?${query.toString()}`);
}

/** POST /api/projects/:id/iteration-fields: the server generates `count` iterations of `durationDays` days. */
export function createIterationField(
  projectId: string,
  input: { name: string; startDate: string; durationDays: number; count: number },
): Promise<ProjectField> {
  return request("POST", path("/api/projects/:id/iteration-fields", { id: projectId }), input);
}

export interface AnalyticsResult {
  throughput: { weekStart: string; count: number; issues?: number; pulls?: number }[];
  cycleTime: CycleStats;
  wip: { status: string; count: number }[];
  /** Items that ended in the window but joined the board after they ended (left out of cycle time). */
  addedAfterEnd?: number;
}

/** GET /api/projects/:id/analytics: since and until are YYYY-MM-DD, both included, at most 366 days apart. */
export function analytics(projectId: string, opts: { since: string; until: string }): Promise<AnalyticsResult> {
  const query = new URLSearchParams({ since: opts.since, until: opts.until });
  return request("GET", `${path("/api/projects/:id/analytics", { id: projectId })}?${query.toString()}`);
}
