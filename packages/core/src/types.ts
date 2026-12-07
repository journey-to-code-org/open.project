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

/** A custom project field (Status is also a field; it stays in `fields` but the board handles it). */
export interface ProjectField {
  id: string;
  name: string;
  /** GitHub's data type: TEXT, NUMBER, DATE, SINGLE_SELECT, ITERATION, or another type we don't edit. */
  dataType: string;
  options?: StatusOption[];
  iterations?: { id: string; title: string; startDate: string; duration: number; completed?: boolean }[];
}

/**
 * One item's value for a field. `value` is what GitHub stores (text, number, ISO date, or the
 * option/iteration id). `display` is what people read (option name, iteration title).
 */
export interface FieldValue {
  fieldId: string;
  name: string;
  dataType: string;
  value: string | number | null;
  display: string;
  /** Multi-select only: the selected option ids (for editing). */
  optionIds?: string[];
}

export interface Project extends ProjectSummary {
  /** ProjectV2.public (schema:25355): anyone can see the project, so draft edits are public writes (D48). */
  public: boolean;
  owner: string;
  status: StatusField | null;
  fields: ProjectField[];
  items: ProjectItem[];
}

/** A label on an issue or pull request, as the item shows it. */
export interface ItemLabel {
  id: string;
  name: string;
  color: string;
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
      /** Optional: present when the item was read through ProjectGateway (the Item fragment). */
      labels?: ItemLabel[];
      milestone?: { number: number; title: string } | null;
      closedAt?: string | null;
      /** Pull requests only. */
      mergedAt?: string | null;
    }
  | { type: "REDACTED" };

export interface ProjectItem {
  /** The ProjectV2Item node id (stable across draft → issue promotion). */
  id: string;
  status: StatusOption | null;
  content: ItemContent;
  /** Assignees of the underlying draft or issue. Empty when the caller can't see the item. */
  assignees: { id: string; login: string }[];
  /** Custom field values on this item, including Status. */
  fields: FieldValue[];
  /** When the item joined the project (cycle time starts here; DESIGN.md D26). Optional for hand-built items. */
  createdAt?: string;
  updatedAt?: string;
  isArchived?: boolean;
}

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found or not accessible`);
    this.name = "NotFoundError";
  }
}

/** A person as GitHub shows them: the node id is what mutations take. */
export interface Actor {
  id: string;
  login: string;
}

/** One page of a paged GitHub connection. `nextCursor` is null on the last page. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * SUCCESS, SKIPPED and NEUTRAL map to SUCCESS, as for GitHub's required checks; FAILURE, TIMED_OUT, CANCELLED,
 * STARTUP_FAILURE, ACTION_REQUIRED and STALE map to FAILURE; no conclusion yet maps to PENDING.
 */
export type CheckState = "SUCCESS" | "FAILURE" | "PENDING";

export interface CheckItem {
  name: string;
  kind: "CHECK_RUN" | "STATUS";
  state: CheckState;
  url: string | null;
  /** CheckRun.checkSuite.app.databaseId; null for commit statuses. */
  appId: number | null;
}

export interface CheckSummary {
  headOid: string | null;
  checks: CheckItem[];
}

/** Exactly one key is set. Mirrors GitHub's ProjectV2FieldValue input. */
export type FieldValueInput = {
  text?: string;
  number?: number;
  date?: string;
  singleSelectOptionId?: string;
  multiSelectOptionIds?: string[];
  iterationId?: string;
};

/**
 * Field creation. ITERATION: the gateway builds the iterations list (schema:26430-26439).
 * Option descriptions are sent as "" when absent (schema:26749-26750).
 */
export type NewFieldInput =
  | { name: string; dataType: "TEXT" | "NUMBER" | "DATE" }
  | { name: string; dataType: "SINGLE_SELECT"; options: { name: string; color: string; description?: string }[] }
  | { name: string; dataType: "MULTI_SELECT"; options: { name: string; color: string; description?: string }[] }
  | { name: string; dataType: "ITERATION"; startDate: string; durationDays: number; count: number };

/** The expected assignee list no longer matches GitHub. HTTP 409. */
export class AssigneeConflictError extends Error {}

/** A gate in the release policy refused the action. HTTP 422. */
export class GateFailedError extends Error {
  constructor(
    public gate: string,
    message: string,
  ) {
    super(message);
  }
}

/** Thrown by guardReadOnly when a document that is not a query is sent through a read gateway. */
export class GraphQLWriteBlockedError extends Error {}

/** The caller sent a value that cannot be used (an empty title, an unknown colour, a built-in field). HTTP 400. */
export class InvalidInputError extends Error {}

/** A paged list had more nodes than the caller allows, so it was not read in full. */
export class ListTruncatedError extends Error {
  constructor(what: string, max: number) {
    super(`${what} has more than ${max} items; refusing to act on a partial list`);
    this.name = "ListTruncatedError";
  }
}

/** Thrown by DiscussionGateway when Discussions are disabled on the repository. HTTP 409. */
export class DiscussionsDisabledError extends Error {}
