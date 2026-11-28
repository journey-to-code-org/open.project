/**
 * Domain types. These are thin, interface-friendly views over GitHub objects.
 * They are never persisted by open.project: GitHub owns them (see ADR 0001).
 */

/** A GraphQL function, e.g. `octokit.graphql`. Bound to whichever identity should act. */
export type GraphQLFn = <T = unknown>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export interface ProjectSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
}

export interface StatusOption {
  id: string;
  name: string;
}

/** The project's single-select "Status" field, which drives board columns. */
export interface StatusField {
  id: string;
  options: StatusOption[];
}

export interface Project extends ProjectSummary {
  owner: string;
  status: StatusField | null;
  items: ProjectItem[];
}

export type ItemContent =
  | { type: "DRAFT_ISSUE"; id: string; title: string; body: string }
  | {
      type: "ISSUE" | "PULL_REQUEST";
      id: string;
      number: number;
      title: string;
      url: string;
      state: string;
      repository: string;
    }
  | { type: "REDACTED" };

export interface ProjectItem {
  /** The ProjectV2Item node id (stable across draft → issue promotion). */
  id: string;
  status: StatusOption | null;
  content: ItemContent;
}

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found or not accessible`);
    this.name = "NotFoundError";
  }
}
