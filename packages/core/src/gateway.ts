import {
  ADD_DRAFT,
  CONVERT_DRAFT,
  FIND_PROJECT,
  GET_ITEM,
  GET_PROJECT,
  LIST_PROJECTS,
  PROJECT_OWNER,
  REPOSITORY_ID,
  SET_STATUS,
} from "./queries";
import {
  NotFoundError,
  type GraphQLFn,
  type ItemContent,
  type Project,
  type ProjectItem,
  type ProjectSummary,
  type StatusField,
} from "./types";

// ---- raw GraphQL shapes (only what we read) ----
interface RawItem {
  id: string;
  type: "DRAFT_ISSUE" | "ISSUE" | "PULL_REQUEST" | "REDACTED";
  fieldValueByName: { optionId: string; name: string } | null | Record<string, never>;
  content:
    | { id: string; title: string; body: string }
    | {
        id: string;
        number: number;
        title: string;
        url: string;
        state: string;
        repository: { nameWithOwner: string };
      }
    | null;
}

type RawOwner = { projectsV2?: { nodes: (ProjectSummary | null)[] }; projectV2?: { id: string } | null } | null;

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
      state: c.state,
      repository: c.repository.nameWithOwner,
    };
  } else {
    content = { type: "REDACTED" };
  }
  return { id: raw.id, status, content };
}

/**
 * Every read and write open.project makes against GitHub Projects V2 goes through here.
 *
 * A gateway is bound to one identity via the GraphQL function it is given. Interfaces build
 * it with the *acting user's* token so GitHub enforces permissions (ADR 0003); background
 * work (notifications) builds it with an installation token.
 */
export class ProjectGateway {
  constructor(private readonly gql: GraphQLFn) {}

  async listProjects(owner: string): Promise<ProjectSummary[]> {
    const data = await this.gql<{ repositoryOwner: RawOwner }>(LIST_PROJECTS, { owner });
    if (!data.repositoryOwner) throw new NotFoundError(`Owner ${owner}`);
    return (data.repositoryOwner.projectsV2?.nodes ?? []).filter((p): p is ProjectSummary => p !== null);
  }

  /** Resolve `owner` + project number (as shown in the project URL) to a node id. */
  async findProjectId(owner: string, number: number): Promise<string> {
    const data = await this.gql<{ repositoryOwner: RawOwner }>(FIND_PROJECT, { owner, number });
    const id = data.repositoryOwner?.projectV2?.id;
    if (!id) throw new NotFoundError(`Project ${owner}#${number}`);
    return id;
  }

  async getProject(id: string): Promise<Project> {
    type Raw = {
      node:
        | (ProjectSummary & {
            owner: { login: string };
            field: StatusField | Record<string, never> | null;
            items: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: RawItem[] };
          })
        | null
        | Record<string, never>;
    };
    let after: string | null = null;
    let project: Project | null = null;
    // Projects cap out at a few thousand items; page through them all.
    do {
      const data: Raw = await this.gql<Raw>(GET_PROJECT, { id, after });
      const node = data.node;
      if (!node || !("items" in node)) throw new NotFoundError(`Project ${id}`);
      if (!project) {
        const field = node.field && "options" in node.field ? (node.field as StatusField) : null;
        project = {
          id: node.id,
          number: node.number,
          title: node.title,
          url: node.url,
          closed: node.closed,
          owner: node.owner.login,
          status: field,
          items: [],
        };
      }
      project.items.push(...node.items.nodes.map(toItem));
      after = node.items.pageInfo.hasNextPage ? node.items.pageInfo.endCursor : null;
    } while (after);
    return project;
  }

  /** Cheap access check: resolves the project's owner login, or throws if the caller can't see it. */
  async getProjectOwner(id: string): Promise<string> {
    const data = await this.gql<{ node: { owner: { login: string } } | null | Record<string, never> }>(PROJECT_OWNER, { id });
    if (!data.node || !("owner" in data.node)) throw new NotFoundError(`Project ${id}`);
    return data.node.owner.login;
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
  async createDraft(projectId: string, title: string, body = ""): Promise<ProjectItem> {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("A draft needs a title");
    const data = await this.gql<{ addProjectV2DraftIssue: { projectItem: RawItem } }>(ADD_DRAFT, {
      projectId,
      title: trimmed,
      body,
    });
    return toItem(data.addProjectV2DraftIssue.projectItem);
  }

  /** Promote a draft into a real issue in `repo` ("owner/name"). The item id is preserved. */
  async promoteDraft(itemId: string, repo: string): Promise<ProjectItem> {
    const [owner, name, ...rest] = repo.split("/");
    if (!owner || !name || rest.length) throw new Error(`Expected "owner/name", got "${repo}"`);
    const r = await this.gql<{ repository: { id: string } | null }>(REPOSITORY_ID, { owner, name });
    if (!r.repository) throw new NotFoundError(`Repository ${repo}`);
    const data = await this.gql<{ convertProjectV2DraftIssueItemToIssue: { item: RawItem } }>(CONVERT_DRAFT, {
      itemId,
      repositoryId: r.repository.id,
    });
    return toItem(data.convertProjectV2DraftIssueItemToIssue.item);
  }

  async setStatus(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void> {
    await this.gql(SET_STATUS, { projectId, itemId, fieldId, optionId });
  }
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
