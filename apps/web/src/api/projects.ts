import type { Actor, FieldForEdit, FieldValueInput, IterationEditRequest, OptionEditRequest, Project, ProjectItem, ProjectSummary } from "@open-project/core";
import { path, request } from "./client";

// Project routes (DESIGN.md 5.1; WP-WEB-PROJECTS). Every call acts as the signed-in person.
// Shared with the planning view and the repository page; the implementation lives in projects-core.ts.
export { addItem, createField, listProjects } from "./projects-core";

const item = (projectId: string, itemId: string, suffix = "") =>
  `${path("/api/projects/:id/items/:itemId", { id: projectId, itemId })}${suffix}`;

export function createProject(owner: string, title: string): Promise<ProjectSummary> {
  return request("POST", path("/api/owners/:owner/projects", { owner }), { title });
}

/** Resolves owner and number (as in the project URL) to the project and its node id. */
export function findProject(owner: string, number: number): Promise<ProjectSummary & { owner: string }> {
  return request("GET", path("/api/owners/:owner/projects/:number", { owner, number }));
}

/** The whole project. `archived` is passed to GitHub (archivedStates), so archived items are read only when asked. */
export function getProject(id: string, archived?: "exclude" | "include" | "only"): Promise<Project> {
  const query = archived && archived !== "exclude" ? `?archived=${archived}` : "";
  return request("GET", `${path("/api/projects/:id", { id })}${query}`);
}

/** Rename, close or reopen. Organisation projects only (D42). */
export function updateProject(
  id: string,
  input: { title?: string; shortDescription?: string; readme?: string; closed?: boolean },
): Promise<void> {
  return request("PATCH", path("/api/projects/:id", { id }), input);
}

/** A public project (Project.public) needs visibilityConfirm "PUBLIC", which the server checks against GitHub (D48). */
export function createDraft(projectId: string, title: string, body = "", visibilityConfirm?: "PUBLIC"): Promise<ProjectItem> {
  return request("POST", path("/api/projects/:id/drafts", { id: projectId }), visibilityConfirm ? { title, body, visibilityConfirm } : { title, body });
}

/** As createDraft: a public project needs visibilityConfirm "PUBLIC" (D48). */
export function updateDraft(
  projectId: string,
  itemId: string,
  input: { title?: string; body?: string },
  visibilityConfirm?: "PUBLIC",
): Promise<void> {
  return request("PATCH", item(projectId, itemId, "/draft"), visibilityConfirm ? { ...input, visibilityConfirm } : input);
}

/**
 * Turns a draft into an issue in `repo` ("owner/name"). A PUBLIC repository needs visibilityConfirm "PUBLIC",
 * which the server checks against the repository's visibility (D37).
 */
export function promote(projectId: string, itemId: string, repo: string, visibilityConfirm?: "PUBLIC"): Promise<ProjectItem> {
  return request("POST", item(projectId, itemId, "/promote"), visibilityConfirm ? { repo, visibilityConfirm } : { repo });
}

export function setStatus(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void> {
  return request("PUT", item(projectId, itemId, "/status"), { fieldId, optionId });
}

export function setField(projectId: string, itemId: string, fieldId: string, value: FieldValueInput): Promise<void> {
  return request("PUT", item(projectId, itemId, `/fields/${encodeURIComponent(fieldId)}`), { value });
}

/** Clears any field value, including single-select and iteration values. */
export function clearField(projectId: string, itemId: string, fieldId: string): Promise<void> {
  return request("DELETE", item(projectId, itemId, `/fields/${encodeURIComponent(fieldId)}`));
}

/**
 * Replaces the assignees with the full list. 409 when GitHub's list is no longer `expectedAssigneeIds`.
 * An issue or pull request in a PUBLIC repository needs visibilityConfirm "PUBLIC" (422 gate "visibility" otherwise).
 */
export function setAssignees(projectId: string, itemId: string, assigneeIds: string[], expectedAssigneeIds: string[], visibilityConfirm?: "PUBLIC"): Promise<void> {
  return request("PUT", item(projectId, itemId, "/assignees"), visibilityConfirm ? { assigneeIds, expectedAssigneeIds, visibilityConfirm } : { assigneeIds, expectedAssigneeIds });
}

/** As setAssignees: content in a PUBLIC repository needs visibilityConfirm "PUBLIC". */
export function assignMe(projectId: string, itemId: string, visibilityConfirm?: "PUBLIC"): Promise<void> {
  return request("POST", item(projectId, itemId, "/assign-me"), visibilityConfirm ? { visibilityConfirm } : undefined);
}

export function archiveItem(projectId: string, itemId: string): Promise<void> {
  return request("POST", item(projectId, itemId, "/archive"));
}

export function unarchiveItem(projectId: string, itemId: string): Promise<void> {
  return request("POST", item(projectId, itemId, "/unarchive"));
}

/** Removes the item from the project. The issue or pull request itself is not deleted. */
export function deleteItem(projectId: string, itemId: string): Promise<void> {
  return request("DELETE", item(projectId, itemId));
}

/** Moves the item after `afterItemId`, or to the top for null. */
export function moveItem(projectId: string, itemId: string, afterItemId: string | null): Promise<void> {
  return request("PUT", item(projectId, itemId, "/position"), { afterItemId });
}

export function renameField(projectId: string, fieldId: string, name: string): Promise<void> {
  return request("PATCH", path("/api/projects/:id/fields/:fieldId", { id: projectId, fieldId }), { name });
}

/** A field with option colours and descriptions, and every iteration with completed ones (D21, D47). */
export function fieldForEdit(projectId: string, fieldId: string): Promise<FieldForEdit> {
  return request("GET", path("/api/projects/:id/fields/:fieldId/edit", { id: projectId, fieldId }));
}

/** Replaces a select field's options. 409 when they changed on GitHub since they were read. */
export function updateFieldOptions(projectId: string, fieldId: string, input: OptionEditRequest): Promise<{ removed: string[] }> {
  return request("PUT", path("/api/projects/:id/fields/:fieldId/options", { id: projectId, fieldId }), input);
}

/** Replaces the iterations that are not completed. 409 when they changed on GitHub since they were read. */
export function updateFieldIterations(projectId: string, fieldId: string, input: IterationEditRequest): Promise<{ removed: string[] }> {
  return request("PUT", path("/api/projects/:id/fields/:fieldId/iterations", { id: projectId, fieldId }), input);
}

export function deleteField(projectId: string, fieldId: string): Promise<void> {
  return request("DELETE", path("/api/projects/:id/fields/:fieldId", { id: projectId, fieldId }));
}

/** Org members matching `query`, for the assignee picker. The server filters (D17). */
export function members(owner: string, query = "", first = 25): Promise<{ members: Actor[] }> {
  const params = new URLSearchParams();
  if (query) params.set("q", query.slice(0, 100));
  params.set("first", String(first));
  return request("GET", `${path("/api/owners/:owner/members", { owner })}?${params.toString()}`);
}

/** One board column's work-in-progress limit: an option of a single-select field. */
export interface ColumnLimitView {
  fieldId: string;
  optionId: string;
  limit: number;
}

/** The project's column limits (kept by open.project; GitHub Projects has none). */
export function columnLimits(projectId: string): Promise<{ limits: ColumnLimitView[] }> {
  return request("GET", path("/api/projects/:id/column-limits", { id: projectId }));
}

/** Sets one column's limit (1 to 999), or removes it with 0. Needs write access to the project. */
export function setColumnLimit(projectId: string, fieldId: string, optionId: string, limit: number): Promise<void> {
  return request("PUT", path("/api/projects/:id/column-limits", { id: projectId }), { fieldId, optionId, limit });
}
