import type { Actor, ItemContent, Project, ProjectItem } from "@open-project/core";
import * as api from "../../api";
import { ApiError } from "../../api/client";
import { groupChange, itemTitle, type Group } from "./view-model";

/** Where focus goes after the next re-read: a control inside a card, or the card itself. */
export interface FocusRequest {
  itemId: string;
  /** "actions" is the card's actions menu (its button takes focus). */
  control?: "move" | "up" | "down" | "edit" | "actions";
}

/** Page-level actions shared by the board, the table and the dialogs (ProjectWorkspace provides them). */
export interface ProjectOps {
  /**
   * Runs one write as the signed-in person, announces `done`, re-reads the project, then moves focus to
   * `focus`. Resolves null on success or the error text, which is also announced.
   */
  run(done: string, write: () => Promise<unknown>, focus?: FocusRequest): Promise<string | null>;
  /** Opens the item dialog for one item. */
  openItem(itemId: string): void;
}

/** The write that moves an item into a group (a Status option, a field option, or no value). */
export function moveToGroup(ops: ProjectOps, project: Project, item: ProjectItem, group: Group, focus?: FocusRequest): Promise<string | null> {
  if (!groupChange(group, project)) return Promise.resolve(null);
  return ops.run(`Moved "${itemTitle(item)}" to ${group.title}`, () => writeGroup(project, item.id, group), focus);
}

/** Puts one item into a group: sets the Status or field option, or clears the field. Nothing for an ungrouped board. */
export async function writeGroup(project: Project, itemId: string, group: Group): Promise<void> {
  const change = groupChange(group, project);
  if (!change) return;
  switch (change.kind) {
    case "status":
      return api.setStatus(project.id, itemId, change.fieldId, change.optionId);
    case "field":
      return api.setField(project.id, itemId, change.fieldId, change.value);
    case "clear":
      return api.clearField(project.id, itemId, change.fieldId);
  }
}

/**
 * Adds a draft straight into a board column: creates it, then sets the column's field (Status by default).
 * Drafts are created with no field values, so the "No status" column needs only the create. If the second write
 * fails, the draft exists without the field, which the re-read shows and the error says.
 */
export function addDraftToGroup(ops: ProjectOps, project: Project, group: Group, title: string, projectPublic: boolean): Promise<string | null> {
  const where = group.optionId === null ? "" : ` to ${group.title}`;
  return ops.run(`Draft "${title}" added${where}`, async () => {
    const created = await api.createDraft(project.id, title, "", projectPublic ? "PUBLIC" : undefined);
    if (group.optionId !== null) await writeGroup(project, created.id, group);
  });
}

export interface AssigneeSearchClient {
  members: (owner: string, query?: string, first?: number) => Promise<{ members: Actor[] }>;
  repoAssignees: (owner: string, repo: string, q: string) => Promise<{ members: Actor[] }>;
}

export const PERSONAL_DRAFT_SEARCH =
  "People search works for organization projects. On a personal project, use Assign to me, or assign people on the issue once it is promoted.";

/**
 * The assignee picker's search for one item. An issue or pull request searches its repository's assignable
 * users, which works on user-owned and org-owned projects alike and offers exactly who GitHub accepts. A draft
 * searches the project owner's organization members; a user owner has none (organization(login) is null, so
 * the members route answers 404), and the picker says what to do instead of showing a bare error.
 */
export function assigneeSearch(
  content: ItemContent,
  owner: string,
  client: AssigneeSearchClient = api,
): (query: string) => Promise<Actor[]> {
  if (content.type === "ISSUE" || content.type === "PULL_REQUEST") {
    const slash = content.repository.indexOf("/");
    if (slash > 0) {
      const repoOwner = content.repository.slice(0, slash);
      const repoName = content.repository.slice(slash + 1);
      return async (query) => (await client.repoAssignees(repoOwner, repoName, query)).members.slice(0, 20);
    }
  }
  return async (query) => {
    try {
      return (await client.members(owner, query, 20)).members;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw new Error(PERSONAL_DRAFT_SEARCH);
      throw err;
    }
  };
}
