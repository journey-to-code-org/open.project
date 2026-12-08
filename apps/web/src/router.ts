// Hash router (WP-WEB-SHELL). parseRoute and formatRoute are inverses for every Route value.
//
// Hash forms (chosen here; DESIGN.md section 4.8 names the union but not the strings):
//   #/                                  home
//   #/orgs/:owner                       owner page (projects for an owner or user)
//   #/projects/:owner/:number[/:view]   project; view is board (default), table, sprint, analytics or settings
//   #/repos/:owner/:repo[/:tab]         repository; tab is overview (default), issues, pulls, discussions,
//                                       milestones, labels or release
//   #/issues/:owner/:repo/:number       issue
//   #/pulls/:owner/:repo/:number        pull request
//   #/discussions/:owner/:repo/:number  discussion
//   #/calendar                          the personal calendar feed page
//   #/owner/PVT_...                     legacy project form; the shell redirects it to the numbered route.
//                                       parseRoute maps it to legacy-project. formatRoute writes it as
//                                       #/legacy/PVT_... so that it round-trips.
//
// A query string after "?" is ignored by parseRoute. Pages that need query state read it themselves.

export type Route =
  | { name: "home" }
  | { name: "owner"; owner: string }
  | { name: "project"; owner: string; number: number; view: "board" | "table" | "sprint" | "analytics" | "settings" }
  | { name: "repo"; owner: string; repo: string; tab: "overview" | "issues" | "intake" | "pulls" | "discussions" | "milestones" | "labels" | "release" }
  | { name: "issue"; owner: string; repo: string; number: number }
  | { name: "pull"; owner: string; repo: string; number: number }
  | { name: "discussion"; owner: string; repo: string; number: number }
  | { name: "calendar" }
  | { name: "settings" }
  | { name: "legacy-project"; projectId: string }
  | { name: "not-found"; path: string };

type ProjectView = Extract<Route, { name: "project" }>["view"];
type RepoTab = Extract<Route, { name: "repo" }>["tab"];

const PROJECT_VIEWS: readonly ProjectView[] = ["board", "table", "sprint", "analytics", "settings"];
const REPO_TABS: readonly RepoTab[] = ["overview", "issues", "intake", "pulls", "discussions", "milestones", "labels", "release"];

// Section 5.0 shared fragments.
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NODE_RE = /^[A-Za-z0-9_=-]{1,100}$/;
const NUMBER_RE = /^[1-9][0-9]{0,9}$/;
const MAX_NUMBER = 2147483647;

function notFound(hash: string): Route {
  return { name: "not-found", path: hash };
}

function decodeSegments(parts: string[]): string[] | null {
  try {
    return parts.map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
}

function parseNumber(text: string): number | null {
  if (!NUMBER_RE.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= MAX_NUMBER ? n : null;
}

export function parseRoute(hash: string): Route {
  const withoutQuery = hash.split("?")[0] ?? "";
  const body = withoutQuery.replace(/^#/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (body === "") return { name: "home" };

  const rawParts = body.split("/");
  const parts = decodeSegments(rawParts);
  if (parts === null || parts.some((part) => part === "")) return notFound(hash);

  const [head, a, b, c] = parts;

  // Legacy form first, so that an owner whose login is "projects" still maps correctly.
  if (parts.length === 2 && a !== undefined && a.startsWith("PVT_") && NODE_RE.test(a)) {
    return { name: "legacy-project", projectId: a };
  }

  switch (head) {
    case "calendar":
      return parts.length === 1 ? { name: "calendar" } : notFound(hash);
    case "settings":
      return parts.length === 1 ? { name: "settings" } : notFound(hash);
    case "orgs": {
      if (parts.length === 2 && a !== undefined && OWNER_RE.test(a)) return { name: "owner", owner: a };
      return notFound(hash);
    }
    case "projects": {
      if (parts.length !== 3 && parts.length !== 4) return notFound(hash);
      if (a === undefined || !OWNER_RE.test(a) || b === undefined) return notFound(hash);
      const number = parseNumber(b);
      const view = parts.length === 4 ? c : "board";
      if (number === null || view === undefined || !PROJECT_VIEWS.includes(view as ProjectView)) return notFound(hash);
      return { name: "project", owner: a, number, view: view as ProjectView };
    }
    case "repos": {
      if (parts.length !== 3 && parts.length !== 4) return notFound(hash);
      if (a === undefined || !OWNER_RE.test(a) || b === undefined || !isRepoName(b)) return notFound(hash);
      const tab = parts.length === 4 ? c : "overview";
      if (tab === undefined || !REPO_TABS.includes(tab as RepoTab)) return notFound(hash);
      return { name: "repo", owner: a, repo: b, tab: tab as RepoTab };
    }
    case "issues":
    case "pulls":
    case "discussions": {
      if (parts.length !== 4) return notFound(hash);
      if (a === undefined || !OWNER_RE.test(a) || b === undefined || !isRepoName(b) || c === undefined) return notFound(hash);
      const number = parseNumber(c);
      if (number === null) return notFound(hash);
      if (head === "issues") return { name: "issue", owner: a, repo: b, number };
      if (head === "pulls") return { name: "pull", owner: a, repo: b, number };
      return { name: "discussion", owner: a, repo: b, number };
    }
    default:
      return notFound(hash);
  }
}

function isRepoName(name: string): boolean {
  return REPO_RE.test(name) && name !== "." && name !== "..";
}

export function formatRoute(route: Route): string {
  switch (route.name) {
    case "home":
      return "#/";
    case "owner":
      return `#/orgs/${enc(route.owner)}`;
    case "project":
      return `#/projects/${enc(route.owner)}/${route.number}/${route.view}`;
    case "repo":
      return `#/repos/${enc(route.owner)}/${enc(route.repo)}/${route.tab}`;
    case "issue":
      return `#/issues/${enc(route.owner)}/${enc(route.repo)}/${route.number}`;
    case "pull":
      return `#/pulls/${enc(route.owner)}/${enc(route.repo)}/${route.number}`;
    case "discussion":
      return `#/discussions/${enc(route.owner)}/${enc(route.repo)}/${route.number}`;
    case "calendar":
      return "#/calendar";
    case "settings":
      return "#/settings";
    case "legacy-project":
      return `#/legacy/${enc(route.projectId)}`;
    case "not-found":
      return route.path;
  }
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Re-reads a page's query state (filters after "?") on every hashchange. A link that changes only the query,
 * such as the plain Issues tab after "Issues in this milestone", keeps the route key, so the page is not
 * remounted and would otherwise keep its old filter while the address shows another. Returns the unsubscribe.
 */
export function watchHashQuery<T>(
  read: (hash: string) => T,
  apply: (next: T) => void,
  target: Pick<EventTarget, "addEventListener" | "removeEventListener"> = globalThis,
  currentHash: () => string = () => location.hash,
): () => void {
  // Only while the address is still this page; leaving it unmounts the page anyway.
  const page = formatRoute(parseRoute(currentHash()));
  const onHash = () => {
    const hash = currentHash();
    if (formatRoute(parseRoute(hash)) === page) apply(read(hash));
  };
  target.addEventListener("hashchange", onHash);
  return () => target.removeEventListener("hashchange", onHash);
}

/** The previous state when the new one formats the same, so a hashchange that changes nothing does not reload. */
export function keepIfSame<T>(previous: T, next: T, format: (state: T) => string): T {
  return format(previous) === format(next) ? previous : next;
}
