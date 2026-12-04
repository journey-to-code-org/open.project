import {
  ADD_ASSIGNEES,
  ADD_DRAFT,
  ADD_ITEM_BY_ID,
  ARCHIVE_ITEM,
  ASSIGN_DRAFT,
  CLEAR_FIELD_VALUE,
  CONTENT_ASSIGNEES,
  CONVERT_DRAFT,
  CREATE_FIELD,
  CREATE_PROJECT,
  DELETE_FIELD,
  DELETE_ITEM,
  FIELD_DATA_TYPE,
  FIND_PROJECT,
  FIND_PROJECT_DETAIL,
  GET_ITEM,
  GET_PROJECT,
  GET_PROJECT_SUMMARY,
  ITEM_FIELD_VALUES,
  LIST_PROJECTS,
  MOVE_ITEM,
  OWNER_ID,
  PROJECT_ACCESS,
  PROJECT_FIELDS,
  PROJECT_OWNER,
  RENAME_FIELD,
  REPOSITORY_ID,
  SET_ASSIGNEES_CONTENT,
  SET_ASSIGNEES_PULL,
  SET_FIELD_VALUE,
  SET_STATUS,
  UNARCHIVE_ITEM,
  UPDATE_DRAFT,
  UPDATE_PROJECT,
  VIEWER,
} from "./queries";
import { pageAll, pageAllOrThrow, type PageInfoLike } from "./graphql";
import { FIELD_FOR_EDIT, UPDATE_FIELD_ITERATIONS, UPDATE_FIELD_OPTIONS } from "./field-edit-queries";
import { planIterationEdit, planOptionEdit, type FieldForEdit, type IterationEditRequest, type OptionEditRequest } from "./field-edit";
import {
  AssigneeConflictError,
  InvalidInputError,
  NotFoundError,
  type FieldValue,
  type FieldValueInput,
  type GraphQLFn,
  type ItemContent,
  type ItemLabel,
  type NewFieldInput,
  type Project,
  type ProjectField,
  type ProjectItem,
  type ProjectSummary,
  type StatusField,
  type StatusOption,
} from "./types";

export type { FieldValueInput } from "./types";

// ---- raw GraphQL shapes (only what we read) ----
type RawNodes<T> = { nodes: T[] };
type RawAssignees = RawNodes<{ id: string; login: string }>;

interface RawFieldRef {
  id: string;
  name: string;
  dataType: string;
}

/** One ProjectV2ItemField*Value; only the member matching its type has its value key. */
type RawFieldValue = {
  field?: RawFieldRef | null;
  text?: string | null;
  number?: number | null;
  date?: string | null;
  optionId?: string;
  name?: string;
  iterationId?: string;
  title?: string;
  value?: string;
  options?: { id: string; name: string }[];
};

interface RawItem {
  id: string;
  type: "DRAFT_ISSUE" | "ISSUE" | "PULL_REQUEST" | "REDACTED";
  isArchived?: boolean;
  createdAt?: string;
  updatedAt?: string;
  fieldValueByName: { optionId: string; name: string } | null | Record<string, never>;
  fieldValues?: { pageInfo?: PageInfoLike; nodes: (RawFieldValue | Record<string, never>)[] };
  content:
    | { id: string; title: string; body: string; assignees?: RawAssignees }
    | {
        id: string;
        number: number;
        title: string;
        url: string;
        issueState?: string;
        prState?: string;
        closedAt?: string | null;
        mergedAt?: string | null;
        repository: { nameWithOwner: string };
        assignees?: RawAssignees;
        labels?: RawNodes<ItemLabel>;
        milestone?: { number: number; title: string } | null;
      }
    | null;
}

type RawIteration = { id: string; title: string; startDate: string; duration: number };

type RawField = {
  id: string;
  name: string;
  dataType: string;
  options?: StatusOption[];
  configuration?: {
    completedIterations?: RawIteration[];
    iterations: RawIteration[];
  };
};

type RawOwner = {
  projectsV2?: { nodes: (ProjectSummary | null)[]; pageInfo?: PageInfoLike };
  projectV2?: { id: string } | null;
} | null;

/** Built-in field types (ProjectV2FieldType, schema:25727). Only these can be created, renamed or deleted. */
const CUSTOM_FIELD_TYPES = new Set(["TEXT", "SINGLE_SELECT", "MULTI_SELECT", "NUMBER", "DATE", "ITERATION"]);
// Validation failures are InvalidInputError (HTTP 400); other failures stay plain Errors (HTTP 500).
/** ProjectV2SingleSelectFieldOptionColor (schema). */
const OPTION_COLORS = new Set(["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"]);

function toFieldValue(n: RawFieldValue): FieldValue | null {
  const f = n.field;
  if (!f?.id) return null;
  const base = { fieldId: f.id, name: f.name, dataType: f.dataType };
  if ("text" in n) return { ...base, value: n.text ?? null, display: n.text ?? "" };
  if ("number" in n) return { ...base, value: n.number ?? null, display: n.number == null ? "" : String(n.number) };
  if ("date" in n) return { ...base, value: n.date ?? null, display: n.date ?? "" };
  if ("optionId" in n) return { ...base, value: n.optionId ?? null, display: n.name ?? "" };
  if ("iterationId" in n) return { ...base, value: n.iterationId ?? null, display: n.title ?? "" };
  if ("options" in n) {
    const options = n.options ?? [];
    const optionIds = options.map((o) => o.id);
    return { ...base, value: optionIds.join(","), display: options.map((o) => o.name).join(", "), optionIds };
  }
  return null;
}

export function toItem(raw: RawItem): ProjectItem {
  const fv = raw.fieldValueByName;
  const status = fv && "optionId" in fv ? { id: fv.optionId, name: fv.name } : null;
  let content: ItemContent;
  const c = raw.content;
  if (raw.type === "DRAFT_ISSUE" && c) {
    content = { type: "DRAFT_ISSUE", id: c.id, title: c.title, body: "body" in c ? c.body : "" };
  } else if ((raw.type === "ISSUE" || raw.type === "PULL_REQUEST") && c && "number" in c) {
    content = {
      type: raw.type,
      id: c.id,
      number: c.number,
      title: c.title,
      url: c.url,
      state: (c.issueState ?? c.prState) as string,
      repository: c.repository.nameWithOwner,
      labels: c.labels?.nodes ?? [],
      milestone: c.milestone ?? null,
      closedAt: c.closedAt ?? null,
      ...(raw.type === "PULL_REQUEST" ? { mergedAt: c.mergedAt ?? null } : {}),
    };
  } else {
    content = { type: "REDACTED" };
  }
  const assignees = c?.assignees?.nodes ?? [];
  const fields = (raw.fieldValues?.nodes ?? [])
    .map((n) => toFieldValue(n as RawFieldValue))
    .filter((v): v is FieldValue => v !== null);
  return {
    id: raw.id,
    status,
    content,
    assignees,
    fields,
    ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    ...(raw.isArchived !== undefined ? { isArchived: raw.isArchived } : {}),
  };
}

/**
 * GitHub lists completed iterations apart from `iterations` (schema:26415-26427). Both are returned here, the
 * completed ones first and marked, so an item whose iteration has ended still finds it.
 */
function toProjectField(raw: RawField): ProjectField {
  const completedRaw = (raw.configuration?.completedIterations ?? []).filter((i) => i && "id" in i);
  const completed = new Set(completedRaw.map((i) => i.id));
  const current = raw.configuration?.iterations ?? [];
  const currentIds = new Set(current.map((i) => i.id));
  const toIteration = (i: RawIteration) => ({
    id: i.id,
    title: i.title,
    startDate: i.startDate,
    duration: i.duration,
    completed: completed.has(i.id),
  });
  return {
    id: raw.id,
    name: raw.name,
    dataType: raw.dataType,
    ...(raw.options ? { options: raw.options } : {}),
    ...(raw.configuration
      ? { iterations: [...completedRaw.filter((i) => !currentIds.has(i.id)), ...current].map(toIteration) }
      : {}),
  };
}

function archivedStatesFor(archived: "exclude" | "include" | "only"): string[] {
  if (archived === "only") return ["ARCHIVED"];
  if (archived === "include") return ["ARCHIVED", "NOT_ARCHIVED"];
  return ["NOT_ARCHIVED"];
}

function sameSet(a: string[], b: string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((x) => right.has(x));
}

/** YYYY-MM-DD plus whole days, in UTC. Returns null when the input is not a real calendar date. */
function addDays(iso: string, days: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Every read and write open.project makes against GitHub Projects V2 goes through here.
 *
 * A gateway is bound to one identity via the GraphQL function it is given. Interfaces build
 * it with the *acting user's* token so GitHub enforces permissions (ADR 0003); background
 * work (notifications) builds it with an installation token, through guardReadOnly.
 */
export class ProjectGateway {
  constructor(private readonly gql: GraphQLFn) {}

  /** Lists the owner's projects, up to `max` (default 100). Paged. */
  async listProjects(owner: string, max = 100): Promise<ProjectSummary[]> {
    return pageAll<ProjectSummary>(async (after) => {
      const data = await this.gql<{ repositoryOwner: RawOwner }>(LIST_PROJECTS, { owner, after });
      if (!data.repositoryOwner) throw new NotFoundError(`Owner ${owner}`);
      const conn = data.repositoryOwner.projectsV2;
      return {
        nodes: (conn?.nodes ?? []).filter((p): p is ProjectSummary => p !== null),
        pageInfo: conn?.pageInfo ?? { hasNextPage: false, endCursor: null },
      };
    }, max);
  }

  /**
   * Create an empty Projects V2 board owned by `owner` (an org or user). Runs as the caller, so
   * GitHub decides whether they may create projects there. Drafts need a project, so this is how
   * an owner with none gets started.
   */
  async createProject(owner: string, title: string): Promise<ProjectSummary> {
    const trimmed = title.trim();
    if (!trimmed) throw new InvalidInputError("A project needs a title");
    const o = await this.gql<{ repositoryOwner: { id: string } | null }>(OWNER_ID, { owner });
    if (!o.repositoryOwner) throw new NotFoundError(`Owner ${owner}`);
    const data = await this.gql<{ createProjectV2: { projectV2: ProjectSummary } }>(CREATE_PROJECT, {
      ownerId: o.repositoryOwner.id,
      title: trimmed,
    });
    return data.createProjectV2.projectV2;
  }

  /** Resolve `owner` + project number (as shown in the project URL) to a node id. */
  async findProjectId(owner: string, number: number): Promise<string> {
    const data = await this.gql<{ repositoryOwner: RawOwner }>(FIND_PROJECT, { owner, number });
    const id = data.repositoryOwner?.projectV2?.id;
    if (!id) throw new NotFoundError(`Project ${owner}#${number}`);
    return id;
  }

  /** The project by owner and number, with its owner login. */
  async findProject(owner: string, number: number): Promise<ProjectSummary & { owner: string }> {
    type Raw = {
      repositoryOwner: { projectV2?: (ProjectSummary & { owner: { login: string } }) | null } | null;
    };
    const data = await this.gql<Raw>(FIND_PROJECT_DETAIL, { owner, number });
    const p = data.repositoryOwner?.projectV2;
    if (!p) throw new NotFoundError(`Project ${owner}#${number}`);
    return { id: p.id, number: p.number, title: p.title, url: p.url, closed: p.closed, owner: p.owner.login };
  }

  /**
   * The whole project: fields, Status options, and every item. `archived` selects which items are
   * included: "exclude" (default), "include", or "only" (GitHub's ProjectV2ItemArchivedState).
   */
  async getProject(id: string, archived: "exclude" | "include" | "only" = "exclude"): Promise<Project> {
    type Raw = {
      node:
        | (ProjectSummary & {
            public: boolean;
            owner: { login: string };
            field: StatusField | Record<string, never> | null;
            fields: { pageInfo?: PageInfoLike; nodes: RawField[] };
            items: { pageInfo: PageInfoLike; nodes: RawItem[] };
          })
        | null
        | Record<string, never>;
    };
    const archivedStates = archivedStatesFor(archived);
    let after: string | null = null;
    let project: Project | null = null;
    // Projects cap out at a few thousand items; page through them all.
    do {
      const data: Raw = await this.gql<Raw>(GET_PROJECT, { id, after, archivedStates });
      const node = data.node;
      if (!node || !("items" in node)) throw new NotFoundError(`Project ${id}`);
      if (!project) {
        const field = node.field && "options" in node.field ? (node.field as StatusField) : null;
        const fieldNodes = [...node.fields.nodes];
        if (node.fields.pageInfo?.hasNextPage) {
          fieldNodes.push(...(await this.restOfFields(id, node.fields.pageInfo.endCursor)));
        }
        const fields = fieldNodes
          .filter((f) => f && "id" in f && "name" in f)
          .map((f) => toProjectField(f));
        project = {
          id: node.id,
          number: node.number,
          title: node.title,
          url: node.url,
          closed: node.closed,
          public: node.public === true,
          owner: node.owner.login,
          status: field,
          fields,
          items: [],
        };
      }
      for (const raw of node.items.nodes) {
        project.items.push(toItem(await this.completeFieldValues(raw)));
      }
      after = node.items.pageInfo.hasNextPage ? node.items.pageInfo.endCursor : null;
    } while (after);
    return project;
  }

  /**
   * The project's fields only (all pages), without its items. For checks such as "is this field in the
   * project", where reading every item would be wasted.
   */
  async getProjectFields(id: string): Promise<ProjectField[]> {
    const nodes = await this.restOfFields(id, null);
    return nodes.filter((f) => f && "id" in f && "name" in f).map((f) => toProjectField(f));
  }

  /** ProjectV2.public: true when anyone can see the project (D48). NotFoundError when the caller can't read it. */
  async isPublic(id: string): Promise<boolean> {
    return (await this.projectAccess(id)).public;
  }

  /**
   * ProjectV2.viewerCanUpdate (schema:25451): whether the caller can change the project, as GitHub decides it.
   * NotFoundError when the caller can't read the project.
   */
  async viewerCanUpdate(id: string): Promise<boolean> {
    return (await this.projectAccess(id)).viewerCanUpdate;
  }

  private async projectAccess(id: string): Promise<{ public: boolean; viewerCanUpdate: boolean }> {
    const data = await this.gql<{ node: { id?: string; public?: boolean; viewerCanUpdate?: boolean } | null }>(PROJECT_ACCESS, { id });
    if (!data.node?.id) throw new NotFoundError(`Project ${id}`);
    return { public: data.node.public === true, viewerCanUpdate: data.node.viewerCanUpdate === true };
  }

  /** Cheap access check: resolves the project's owner login, or throws if the caller can't see it. */
  async getProjectOwner(id: string): Promise<string> {
    const data = await this.gql<{ node: { owner: { login: string } } | null | Record<string, never> }>(PROJECT_OWNER, { id });
    if (!data.node || !("owner" in data.node)) throw new NotFoundError(`Project ${id}`);
    return data.node.owner.login;
  }

  /**
   * A project's id, number, title and owner login, read as the caller, with no items or fields (use this, not
   * getProject, when only the name is needed). A null node, a node that is not a project, or a project with no owner
   * login is NotFoundError.
   */
  async getProjectSummary(id: string): Promise<{ id: string; number: number; title: string; owner: string }> {
    type Raw = { node: { id?: string; number?: number; title?: string; owner?: { login?: string } } | null };
    const data = await this.gql<Raw>(GET_PROJECT_SUMMARY, { id });
    const p = data.node;
    const owner = p?.owner?.login;
    if (!p?.id || typeof p.number !== "number" || typeof p.title !== "string" || !owner) {
      throw new NotFoundError(`Project ${id}`);
    }
    return { id: p.id, number: p.number, title: p.title, owner };
  }

  /** Title, shortDescription, readme or closed. At least one must be given. */
  async updateProject(id: string, input: { title?: string; shortDescription?: string; readme?: string; closed?: boolean }): Promise<void> {
    if (Object.values(input).every((v) => v === undefined)) throw new InvalidInputError("Nothing to update");
    const title = input.title?.trim();
    if (input.title !== undefined && !title) throw new InvalidInputError("A project needs a title");
    await this.gql(UPDATE_PROJECT, {
      projectId: id,
      title,
      shortDescription: input.shortDescription,
      readme: input.readme,
      closed: input.closed,
    });
  }

  async getItem(itemId: string): Promise<ProjectItem & { project: { id: string; title: string; url: string } }> {
    const data = await this.gql<{ node: (RawItem & { project: { id: string; title: string; url: string } }) | null }>(
      GET_ITEM,
      { id: itemId },
    );
    if (!data.node || !("project" in data.node)) throw new NotFoundError(`Item ${itemId}`);
    return { ...toItem(data.node), project: data.node.project };
  }

  /** Draft issues live only in the project, so planning doesn't spam the repo (plan §3). */
  async createDraft(projectId: string, title: string, body = "", assigneeIds?: string[]): Promise<ProjectItem> {
    const trimmed = title.trim();
    if (!trimmed) throw new InvalidInputError("A draft needs a title");
    const data = await this.gql<{ addProjectV2DraftIssue: { projectItem: RawItem } }>(ADD_DRAFT, {
      projectId,
      title: trimmed,
      body,
      ...(assigneeIds ? { assigneeIds } : {}),
    });
    return toItem(data.addProjectV2DraftIssue.projectItem);
  }

  /** Changes a draft's title and/or body. The item must be a draft. */
  async updateDraft(itemId: string, input: { title?: string; body?: string }): Promise<void> {
    if (input.title === undefined && input.body === undefined) throw new InvalidInputError("Nothing to update");
    const title = input.title?.trim();
    if (input.title !== undefined && !title) throw new InvalidInputError("A draft needs a title");
    const item = await this.getItem(itemId);
    if (item.content.type !== "DRAFT_ISSUE") throw new InvalidInputError("Only a draft's title and body can be changed here");
    await this.gql(UPDATE_DRAFT, { draftId: item.content.id, title, body: input.body });
  }

  /**
   * Promote a draft into a real issue in `repo` ("owner/name"). The item id is preserved.
   * convertProjectV2DraftIssueItemToIssue takes a repository node id, so it is resolved first (schema:17907).
   */
  async promoteDraft(itemId: string, repo: string): Promise<ProjectItem> {
    const [owner, name, ...rest] = repo.split("/");
    if (!owner || !name || rest.length) throw new InvalidInputError(`Expected "owner/name", got "${repo}"`);
    const r = await this.gql<{ repository: { id: string } | null }>(REPOSITORY_ID, { owner, name });
    if (!r.repository) throw new NotFoundError(`Repository ${repo}`);
    const data = await this.gql<{ convertProjectV2DraftIssueItemToIssue: { item: RawItem } }>(CONVERT_DRAFT, {
      itemId,
      repositoryId: r.repository.id,
    });
    return toItem(data.convertProjectV2DraftIssueItemToIssue.item);
  }

  /** Adds an existing issue or pull request to the project by its content node id. */
  async addItem(projectId: string, contentId: string): Promise<ProjectItem> {
    const data = await this.gql<{ addProjectV2ItemById: { item: RawItem | null } }>(ADD_ITEM_BY_ID, { projectId, contentId });
    if (!data.addProjectV2ItemById.item) throw new NotFoundError(`Content ${contentId}`);
    return toItem(data.addProjectV2ItemById.item);
  }

  async setStatus(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void> {
    await this.gql(SET_STATUS, { projectId, itemId, fieldId, optionId });
  }

  /**
   * Set one custom field on an item. `value` is exactly one of GitHub's ProjectV2FieldValue
   * keys: text, number, date (YYYY-MM-DD), singleSelectOptionId, multiSelectOptionIds, or iterationId.
   */
  async setFieldValue(projectId: string, itemId: string, fieldId: string, value: FieldValueInput): Promise<void> {
    if (Object.keys(value).length !== 1) throw new InvalidInputError("A field value needs exactly one of text, number, date, option or iteration");
    await this.gql(SET_FIELD_VALUE, { projectId, itemId, fieldId, value });
  }

  /** Clears one custom field on an item. */
  async clearFieldValue(projectId: string, itemId: string, fieldId: string): Promise<void> {
    await this.gql(CLEAR_FIELD_VALUE, { projectId, itemId, fieldId });
  }

  /**
   * Add the caller to a draft's or issue's assignees. Drafts only take a full list, so we send
   * the existing assignees plus the caller; issues take an additive list.
   * The call sequence (GetItem, Viewer, then one mutation) is pinned by gateway.test.ts.
   */
  async assignToMe(itemId: string): Promise<void> {
    const item = await this.getItem(itemId);
    const { viewer } = await this.gql<{ viewer: { id: string } }>(VIEWER);
    const current = item.assignees.map((a) => a.id);
    if (current.includes(viewer.id)) return;
    if (item.content.type === "DRAFT_ISSUE") {
      await this.gql(ASSIGN_DRAFT, { draftId: item.content.id, assigneeIds: [...current, viewer.id] });
    } else if (item.content.type === "ISSUE" || item.content.type === "PULL_REQUEST") {
      await this.gql(ADD_ASSIGNEES, { assignableId: item.content.id, assigneeIds: [viewer.id] });
    } else {
      throw new NotFoundError(`Item ${itemId}`);
    }
  }

  /**
   * Replaces the assignees of the item's draft, issue or pull request with `assigneeIds`, but only if
   * the current list is exactly `expectedAssigneeIds`. The current list is read in full; a list
   * longer than 100 is refused (ListTruncatedError), so a partial list is never written back.
   */
  async setAssignees(itemId: string, assigneeIds: string[], expectedAssigneeIds: string[]): Promise<void> {
    const item = await this.getItem(itemId);
    if (item.content.type === "REDACTED") throw new NotFoundError(`Item ${itemId}`);
    const contentId = item.content.id;
    const current = await pageAllOrThrow<{ id: string; login: string }>(
      `Assignees of ${itemId}`,
      async (after) => {
        const data = await this.gql<{
          node: { assignees?: { pageInfo: PageInfoLike; nodes: { id: string; login: string }[] } } | null;
        }>(CONTENT_ASSIGNEES, { id: contentId, after });
        const conn = data.node?.assignees;
        if (!conn) throw new NotFoundError(`Item ${itemId}`);
        return { nodes: conn.nodes, pageInfo: conn.pageInfo };
      },
      100,
    );
    if (!sameSet(current.map((a) => a.id), expectedAssigneeIds)) {
      throw new AssigneeConflictError("The assignees changed since you loaded them. Reload and try again.");
    }
    if (item.content.type === "DRAFT_ISSUE") {
      await this.gql(UPDATE_DRAFT, { draftId: contentId, assigneeIds });
    } else if (item.content.type === "ISSUE") {
      await this.gql(SET_ASSIGNEES_CONTENT, { id: contentId, assigneeIds });
    } else {
      await this.gql(SET_ASSIGNEES_PULL, { pullRequestId: contentId, assigneeIds });
    }
  }

  async setArchived(projectId: string, itemId: string, archived: boolean): Promise<void> {
    await this.gql(archived ? ARCHIVE_ITEM : UNARCHIVE_ITEM, { projectId, itemId });
  }

  /** Removes the item from the project. The draft or issue itself is not deleted. */
  async deleteItem(projectId: string, itemId: string): Promise<void> {
    await this.gql(DELETE_ITEM, { projectId, itemId });
  }

  /** Moves the item after `afterItemId`, or to the top when it is null. */
  async moveItem(projectId: string, itemId: string, afterItemId: string | null): Promise<void> {
    await this.gql(MOVE_ITEM, { projectId, itemId, afterId: afterItemId });
  }

  /**
   * Creates a custom field. For ITERATION the iterations are generated from startDate and durationDays
   * (schema:26430-26439). Option descriptions are "" when absent (schema:26749-26750).
   */
  async createField(projectId: string, input: NewFieldInput): Promise<ProjectField> {
    const name = input.name.trim();
    if (!name) throw new InvalidInputError("A field needs a name");
    const vars: Record<string, unknown> = { projectId, dataType: input.dataType, name };
    switch (input.dataType) {
      case "TEXT":
      case "NUMBER":
      case "DATE":
        break;
      case "SINGLE_SELECT":
        vars.singleSelectOptions = optionsFor(input.options);
        break;
      case "MULTI_SELECT":
        vars.multiSelectOptions = optionsFor(input.options);
        break;
      case "ITERATION":
        vars.iterationConfiguration = iterationConfigFor(input.startDate, input.durationDays, input.count);
        break;
      default:
        throw new InvalidInputError(`Unsupported field type ${String((input as { dataType: unknown }).dataType)}`);
    }
    const data = await this.gql<{ createProjectV2Field: { projectV2Field: RawField } }>(CREATE_FIELD, vars);
    return toProjectField(data.createProjectV2Field.projectV2Field);
  }

  /** Renames a custom field. Built-in fields (ASSIGNEES, LABELS, ...) are refused. */
  async renameField(fieldId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new InvalidInputError("A field needs a name");
    await this.assertCustomField(fieldId);
    await this.gql(RENAME_FIELD, { fieldId, name: trimmed });
  }

  /** Deletes a custom field. Built-in field types are refused (critic 3 item 16). */
  async deleteField(fieldId: string): Promise<void> {
    await this.assertCustomField(fieldId);
    await this.gql(DELETE_FIELD, { fieldId });
  }

  /**
   * A field read for editing (D21, D47): options with colour and description, iterations with completed ones.
   * NotFound when the field is missing, unreadable, or not in `projectId`. Organisation issue fields are refused (D21).
   */
  async getFieldForEdit(projectId: string, fieldId: string): Promise<FieldForEdit> {
    type RawIt = { id: string; title: string; startDate: string; duration: number };
    const data = await this.gql<{
      node: {
        id?: string;
        name?: string;
        dataType?: string;
        isIssueField?: boolean;
        project?: { id: string };
        options?: { id: string; name: string; color: string; description: string | null }[];
        configuration?: { duration: number; iterations: RawIt[]; completedIterations: RawIt[] };
      } | null;
    }>(FIELD_FOR_EDIT, { id: fieldId });
    const n = data.node;
    if (!n?.id || !n.dataType || n.project?.id !== projectId) throw new NotFoundError(`Field ${fieldId}`);
    if (n.isIssueField) throw new InvalidInputError("Organisation issue fields cannot be changed here");
    const field: FieldForEdit = { id: n.id, name: n.name ?? "", dataType: n.dataType, projectId };
    if (n.options) field.options = n.options.map((o) => ({ id: o.id, name: o.name, color: o.color, description: o.description ?? "" }));
    if (n.configuration) {
      const completedIds = new Set(n.configuration.completedIterations.map((i) => i.id));
      const current = n.configuration.iterations.filter((i) => !completedIds.has(i.id));
      field.iterations = [
        ...n.configuration.completedIterations.map((i) => ({ ...i, completed: true })),
        ...current.map((i) => ({ ...i, completed: false })),
      ];
      field.defaultDuration = n.configuration.duration;
    }
    return field;
  }

  /**
   * Replaces a select field's options (D21). Existing options keep their id, so item values stay; an option left out
   * is removed only when it is named in removeOptionIds. A field changed since the client read it: FieldConflictError.
   */
  async updateFieldOptions(projectId: string, fieldId: string, req: OptionEditRequest): Promise<{ removed: string[] }> {
    const field = await this.getFieldForEdit(projectId, fieldId);
    const plan = planOptionEdit(field, req);
    const key = field.dataType === "MULTI_SELECT" ? "multiSelectOptions" : "singleSelectOptions";
    await this.gql(UPDATE_FIELD_OPTIONS, { fieldId, [key]: plan.options });
    return { removed: plan.removed };
  }

  /**
   * Replaces an iteration field's iterations (D47): edit, add or remove the ones not yet completed. Completed
   * iterations are sent back unchanged. Removal needs removeIterationIds, as for options.
   */
  async updateFieldIterations(projectId: string, fieldId: string, req: IterationEditRequest): Promise<{ removed: string[] }> {
    const field = await this.getFieldForEdit(projectId, fieldId);
    const plan = planIterationEdit(field, req);
    await this.gql(UPDATE_FIELD_ITERATIONS, { fieldId, iterationConfiguration: plan.configuration });
    return { removed: plan.removed };
  }

  private async assertCustomField(fieldId: string): Promise<void> {
    const data = await this.gql<{ node: { dataType?: string } | null }>(FIELD_DATA_TYPE, { id: fieldId });
    const dataType = data.node?.dataType;
    if (!dataType) throw new NotFoundError(`Field ${fieldId}`);
    if (!CUSTOM_FIELD_TYPES.has(dataType)) throw new InvalidInputError(`${dataType} is a built-in field and cannot be changed here`);
  }

  /** Pages the fields from `startCursor` (null for the first page; GET_PROJECT returns the first 100 itself). */
  private async restOfFields(projectId: string, startCursor: string | null): Promise<RawField[]> {
    return pageAll<RawField>(async (after) => {
      const data = await this.gql<{ node: { fields: { pageInfo: PageInfoLike; nodes: RawField[] } } | null }>(PROJECT_FIELDS, {
        id: projectId,
        after: after ?? startCursor,
      });
      const conn = data.node?.fields;
      if (!conn) throw new NotFoundError(`Project ${projectId}`);
      return { nodes: conn.nodes, pageInfo: conn.pageInfo };
    }, 1000);
  }

  /** Pages the rest of an item's field values when the Item fragment's first 100 are not all of them. */
  private async completeFieldValues(raw: RawItem): Promise<RawItem> {
    const first = raw.fieldValues;
    if (!first?.pageInfo?.hasNextPage) return raw;
    const start = first.pageInfo.endCursor;
    const rest = await pageAll<RawFieldValue | Record<string, never>>(async (after) => {
      const data = await this.gql<{
        node: { fieldValues: { pageInfo: PageInfoLike; nodes: (RawFieldValue | Record<string, never>)[] } } | null;
      }>(ITEM_FIELD_VALUES, { id: raw.id, after: after ?? start });
      const conn = data.node?.fieldValues;
      if (!conn) throw new NotFoundError(`Item ${raw.id}`);
      return { nodes: conn.nodes, pageInfo: conn.pageInfo };
    }, 1000);
    return { ...raw, fieldValues: { nodes: [...first.nodes, ...rest] } };
  }
}

/** Validates select options. Names are trimmed; a missing description becomes "" (schema:26749-26750). */
function optionsFor(options: { name: string; color: string; description?: string }[]) {
  if (options.length === 0) throw new InvalidInputError("A select field needs at least one option");
  return options.map((o) => {
    const name = o.name.trim();
    if (!name) throw new InvalidInputError("Every option needs a name");
    if (!OPTION_COLORS.has(o.color)) throw new InvalidInputError(`Unknown option colour ${o.color}`);
    return { name, color: o.color, description: o.description ?? "" };
  });
}

/**
 * Builds the ProjectV2IterationFieldConfigurationInput: `count` consecutive iterations of
 * `durationDays` days from `startDate`. The day and count bounds are open questions for GitHub (VERIFY).
 */
function iterationConfigFor(startDate: string, durationDays: number, count: number) {
  if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 90) {
    throw new InvalidInputError("An iteration lasts 1 to 90 days");
  }
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new InvalidInputError("A field has 1 to 50 iterations");
  if (addDays(startDate, 0) === null) throw new InvalidInputError("startDate must be a real date in YYYY-MM-DD form");
  const iterations = Array.from({ length: count }, (_, i) => ({
    title: `Iteration ${i + 1}`,
    startDate: addDays(startDate, i * durationDays) as string,
    duration: durationDays,
  }));
  return { startDate, duration: durationDays, iterations };
}

/** Group items into board columns by Status option, in the project's option order. */
export function toBoard(project: Project): { option: { id: string; name: string } | null; items: ProjectItem[] }[] {
  const columns = (project.status?.options ?? []).map((option) => ({
    option,
    items: project.items.filter((i) => i.status?.id === option.id),
  }));
  const unsorted = project.items.filter((i) => !i.status || !columns.some((c) => c.option.id === i.status?.id));
  return [{ option: null, items: unsorted }, ...columns];
}

export function itemTitle(item: ProjectItem): string {
  return item.content.type === "REDACTED" ? "(no access)" : item.content.title;
}
