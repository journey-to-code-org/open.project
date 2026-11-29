import type { ProjectSummary } from "@open-project/core";
import * as api from "../../api";

export type FoundProject = ProjectSummary & { owner: string };

/**
 * Resolves a project route's owner and number to the project. It asks GitHub for that number directly
 * (GET /api/owners/:owner/projects/:number), so a board outside the owner's 100 most recently updated
 * projects still opens; listProjects is capped at 100 and must not be used for this.
 */
export function resolveProject(owner: string, number: number, find: typeof api.findProject = api.findProject): Promise<FoundProject> {
  return find(owner, number);
}
