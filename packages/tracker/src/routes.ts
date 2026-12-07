// TRACKER_ROUTES parsing and route matching (ADR 0012, D57). Default-deny: a malformed route throws at boot, so no
// ticket is ever written through a route nobody checked.
import type { TrackerProvider } from "@open-project/store";
import type { ExternalTicket, GithubKind, TrackerRoute } from "./types";

const SETTINGS = new Set([
  "provider",
  "project",
  "kind",
  "repository",
  "githubProject",
  "initialStatus",
  "discussionCategory",
  "requireLabel",
  "issueTypes",
  "allowPublic",
  "syncStatus",
  "syncComments",
]);
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** The bridge's project is free text (B-h): letters, digits, "_" and "-", up to 64 characters. */
const BRIDGE_PROJECT_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const OWNER = /^[A-Za-z0-9-]{1,39}$/;

type Enabled = { jira: boolean; linear: boolean; bridge: boolean };

/** Parses and validates TRACKER_ROUTES. Unset or empty gives []. Any invalid entry throws with the entry's index. */
export function parseTrackerRoutes(raw: string | undefined, enabled: Enabled): TrackerRoute[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("TRACKER_ROUTES must be a JSON array");
  }
  if (!Array.isArray(parsed)) throw new Error("TRACKER_ROUTES must be a JSON array");
  return parsed.map((entry: unknown, i: number) => parseRoute(entry, i, enabled));
}

/** The first route for this provider whose project, label and issue type match the ticket, or null. */
export function matchRoute(
  routes: TrackerRoute[],
  provider: TrackerProvider,
  ticket: Pick<ExternalTicket, "projectKey" | "labels" | "issueType">,
): TrackerRoute | null {
  const project = ticket.projectKey.toUpperCase();
  const labels = ticket.labels.map(lower);
  const issueType = ticket.issueType === null ? null : lower(ticket.issueType);
  return (
    routes.find(
      (r) =>
        r.provider === provider &&
        r.project === project &&
        (r.requireLabel === null || labels.includes(lower(r.requireLabel))) &&
        (r.issueTypes === null || (issueType !== null && r.issueTypes.map(lower).includes(issueType))),
    ) ?? null
  );
}

/**
 * The identity of a route (D-route): provider, project, kind, repository and board. A link stores it when it is created,
 * and a status write or an outbound send stops when no configured route has the same key any more (default-deny).
 * Each part is empty when the route has none.
 */
export function routeKeyOf(route: TrackerRoute): string {
  const board = route.githubProject ? `${route.githubProject.owner}/${route.githubProject.number}` : "";
  return [route.provider, route.project, route.kind, route.repository ?? "", board].join("|");
}

/** Whether a configured route has this key. */
/** The configured route with this key, or undefined. */
export function routeByKey(routes: TrackerRoute[], key: string | null | undefined): TrackerRoute | undefined {
  return key ? routes.find((route) => routeKeyOf(route) === key) : undefined;
}

export function routeExists(routes: TrackerRoute[], key: string): boolean {
  return routes.some((route) => routeKeyOf(route) === key);
}

function parseRoute(entry: unknown, i: number, enabled: Enabled): TrackerRoute {
  if (!isRecord(entry)) throw invalid(i, "must be an object");
  for (const key of Object.keys(entry)) {
    if (!SETTINGS.has(key)) throw invalid(i, `unknown setting "${key}"`);
  }

  const provider = entry.provider;
  if (provider !== "jira" && provider !== "linear" && provider !== "bridge") {
    throw invalid(i, 'provider must be "jira", "linear" or "bridge"');
  }
  if (!enabled[provider]) throw invalid(i, `${provider} is not configured`);

  const project = entry.project;
  if (provider === "bridge") {
    if (typeof project !== "string" || !BRIDGE_PROJECT_KEY.test(project)) {
      throw invalid(i, "project must be letters, digits, _ and - (at most 64)");
    }
  } else if (typeof project !== "string" || !PROJECT_KEY.test(project)) {
    throw invalid(i, "project must be a Jira project key or Linear team key");
  }

  const kind = entry.kind;
  if (!isKind(kind)) throw invalid(i, 'kind must be "issue", "draft" or "discussion"');

  const githubProject = githubProjectOf(i, kind, entry.githubProject);
  const initialStatus = textOrNull(i, "initialStatus", entry.initialStatus, 80);
  if (initialStatus !== null && githubProject === null) throw invalid(i, "initialStatus needs githubProject");

  return {
    provider,
    project: project.toUpperCase(),
    kind,
    repository: repositoryOf(i, kind, entry.repository),
    githubProject,
    initialStatus,
    discussionCategory: categoryOf(i, kind, entry.discussionCategory),
    requireLabel: textOrNull(i, "requireLabel", entry.requireLabel, 255),
    issueTypes: issueTypesOf(i, provider, entry.issueTypes),
    allowPublic: flagOf(i, "allowPublic", entry.allowPublic),
    syncStatus: flagOf(i, "syncStatus", entry.syncStatus),
    syncComments: flagOf(i, "syncComments", entry.syncComments),
  };
}

function repositoryOf(i: number, kind: GithubKind, value: unknown): string | null {
  if (kind === "draft") {
    if (value === undefined || value === null) return null;
    throw invalid(i, "repository must be absent for draft");
  }
  if (typeof value !== "string" || !REPOSITORY.test(value)) throw invalid(i, "repository must be owner/name");
  return value;
}

function githubProjectOf(i: number, kind: GithubKind, value: unknown): TrackerRoute["githubProject"] {
  if (value === undefined || value === null) {
    if (kind === "draft") throw invalid(i, "githubProject is required for draft");
    return null;
  }
  if (kind === "discussion") throw invalid(i, "githubProject must be null for discussion");
  if (!isRecord(value)) throw invalid(i, "githubProject must be an object");
  for (const key of Object.keys(value)) {
    if (key !== "owner" && key !== "number") throw invalid(i, `githubProject has unknown setting "${key}"`);
  }
  const owner = value.owner;
  if (typeof owner !== "string" || !OWNER.test(owner)) throw invalid(i, "githubProject.owner must be a GitHub login");
  const number = value.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    throw invalid(i, "githubProject.number must be a positive integer");
  }
  return { owner, number };
}

function categoryOf(i: number, kind: GithubKind, value: unknown): string | null {
  if (kind !== "discussion") {
    if (value === undefined || value === null) return null;
    throw invalid(i, "discussionCategory is only for discussion");
  }
  if (value === undefined || value === null) throw invalid(i, "discussionCategory is required for discussion");
  return boundedText(i, "discussionCategory", value, 80);
}

/** Issue types are Jira's and the bridge's (the bridge's ticket may carry a type); Linear has none. */
function issueTypesOf(i: number, provider: TrackerProvider, value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (provider === "linear") throw invalid(i, "issueTypes is only for jira and bridge");
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw invalid(i, "issueTypes must be an array of 1 to 20 names");
  }
  return value.map((name: unknown) => boundedText(i, "issueTypes entries", name, 80));
}

function flagOf(i: number, field: string, value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw invalid(i, `${field} must be true or false`);
  return value;
}

function textOrNull(i: number, field: string, value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  return boundedText(i, field, value, max);
}

function boundedText(i: number, field: string, value: unknown, max: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) {
    throw invalid(i, `${field} must be a string of 1 to ${max} characters`);
  }
  return value;
}

function isKind(value: unknown): value is GithubKind {
  return value === "issue" || value === "draft" || value === "discussion";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(i: number, message: string): Error {
  return new Error(`TRACKER_ROUTES[${i}]: ${message}`);
}

function lower(text: string): string {
  return text.toLowerCase();
}
