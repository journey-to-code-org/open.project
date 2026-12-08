// Where the person last was, kept in this browser so the app can offer it again: the navigation goes back to the
// last repository and board, and the home page lists recent places. Only addresses are kept (owner, repository
// name, project number), which the browser's own history already holds. No title or other GitHub content is
// stored. Signing out clears it.
import type { Route } from "./router";

const KEY = "open.project:recent";
const MAX_PLACES = 6;

export type RecentPlace = { kind: "project"; owner: string; number: number } | { kind: "repo"; owner: string; repo: string };

export interface Recent {
  owner: string | null;
  repo: { owner: string; repo: string } | null;
  project: { owner: string; number: number } | null;
  /** Newest first, no repeats. */
  places: RecentPlace[];
}

export const NO_RECENT: Recent = { owner: null, repo: null, project: null, places: [] };

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): Store | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 100;
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

function readPlace(v: unknown): RecentPlace | null {
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, unknown>;
  if (p.kind === "project" && isText(p.owner) && isNumber(p.number)) return { kind: "project", owner: p.owner, number: p.number };
  if (p.kind === "repo" && isText(p.owner) && isText(p.repo)) return { kind: "repo", owner: p.owner, repo: p.repo };
  return null;
}

/** What is stored, or nothing when storage is unavailable or holds something else. Never throws. */
export function readRecent(store: Store | null = storage()): Recent {
  try {
    const raw = store?.getItem(KEY);
    if (!raw) return NO_RECENT;
    const v = JSON.parse(raw) as Record<string, unknown>;
    const places = (Array.isArray(v.places) ? v.places : []).map(readPlace).filter((p): p is RecentPlace => p !== null).slice(0, MAX_PLACES);
    const repo = readPlace({ kind: "repo", ...(v.repo as object) });
    const project = readPlace({ kind: "project", ...(v.project as object) });
    return {
      owner: isText(v.owner) ? v.owner : null,
      repo: repo?.kind === "repo" ? { owner: repo.owner, repo: repo.repo } : null,
      project: project?.kind === "project" ? { owner: project.owner, number: project.number } : null,
      places,
    };
  } catch {
    return NO_RECENT;
  }
}

const samePlace = (a: RecentPlace, b: RecentPlace) =>
  a.kind === b.kind && a.owner === b.owner && (a.kind === "project" ? a.number === (b as typeof a).number : a.repo === (b as typeof a).repo);

/** The recent state after visiting a route. Routes without an owner change nothing. */
export function withVisit(recent: Recent, route: Route): Recent {
  let place: RecentPlace | null = null;
  let next = recent;
  switch (route.name) {
    case "owner":
      next = { ...recent, owner: route.owner };
      break;
    case "project":
      place = { kind: "project", owner: route.owner, number: route.number };
      next = { ...recent, owner: route.owner, project: { owner: route.owner, number: route.number } };
      break;
    case "repo":
    case "issue":
    case "pull":
    case "discussion":
      place = { kind: "repo", owner: route.owner, repo: route.repo };
      next = { ...recent, owner: route.owner, repo: { owner: route.owner, repo: route.repo } };
      break;
    default:
      return recent;
  }
  if (!place) return next;
  const kept = place;
  return { ...next, places: [kept, ...recent.places.filter((p) => !samePlace(p, kept))].slice(0, MAX_PLACES) };
}

/** Records a visit and returns the new state. A full or blocked storage is ignored. */
export function recordVisit(route: Route, store: Store | null = storage()): Recent {
  const next = withVisit(readRecent(store), route);
  try {
    store?.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage is a convenience only.
  }
  return next;
}

export function clearRecent(store: Store | null = storage()): void {
  try {
    store?.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}
