import type { NewFieldInput, ProjectField, ProjectItem, ProjectSummary } from "@open-project/core";
import { path, request } from "./client";

/** Shared by the board, the planning view and the repository "Add to board" action (WP-WEB-SHELL). */
export function listProjects(owner: string): Promise<{ projects: ProjectSummary[]; installed: boolean }> {
  return request("GET", path("/api/owners/:owner/projects", { owner }));
}

/** POST /api/projects/:id/items: adds an existing issue or pull request by its content node id. */
export function addItem(projectId: string, contentId: string): Promise<ProjectItem> {
  return request("POST", path("/api/projects/:id/items", { id: projectId }), { contentId });
}

/** POST /api/projects/:id/fields: creates a field. Iteration fields generate their iterations on the server. */
export function createField(projectId: string, input: NewFieldInput): Promise<ProjectField> {
  return request("POST", path("/api/projects/:id/fields", { id: projectId }), input);
}
