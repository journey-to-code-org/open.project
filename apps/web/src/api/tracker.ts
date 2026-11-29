// Tracker links and tracker accounts (ADR 0012). A link ties a Jira, Linear or other-tool (bridge) ticket to a GitHub
// item; an account ties a tracker person to a GitHub user. The web app confirms new accounts and manages both here.
import { path, request } from "./client";

export type TrackerProviderName = "jira" | "linear" | "bridge";
export type TrackerGithubKind = "draft" | "issue" | "discussion";

/** One ticket linked to a GitHub item. No external ids or tracker-side text beyond the key and URL. */
export interface TrackerLinkView {
  id: string;
  provider: TrackerProviderName;
  externalKey: string;
  externalUrl: string;
  githubKind: TrackerGithubKind;
  repository: string | null;
  syncStatus: boolean;
  /** Epoch milliseconds. */
  createdAt: number;
  /** True when the caller created the link, the only person who may remove it. */
  canRemove: boolean;
}

export interface TrackerAccountView {
  provider: TrackerProviderName;
  /** Epoch milliseconds. */
  linkedAt: number;
}

/**
 * How the waiting account was proven: "identity" when the person signed in to the tracker, "code" when a bridge
 * tool sent a one-time code. The web app words the question differently for each.
 */
export type TrackerPendingKind = "identity" | "code";

/** The tracker, display name and proof of the account waiting in this browser after a link comment. */
export function trackerPending(): Promise<{ provider: TrackerProviderName; displayName: string; kind: TrackerPendingKind }> {
  return request("GET", "/auth/tracker/pending");
}

/** Links the waiting tracker account to the signed-in GitHub account. Nothing is linked until this runs. */
export function confirmTrackerLink(): Promise<{ linked: true; provider: TrackerProviderName; requeued: number }> {
  return request("POST", "/auth/tracker/confirm");
}

export function cancelTrackerLink(): Promise<void> {
  return request("POST", "/auth/tracker/cancel");
}

/** The ticket links of one project. The server answers 404 when the caller cannot read the project. */
export function projectTrackerLinks(owner: string, number: number): Promise<{ links: TrackerLinkView[] }> {
  return request("GET", path("/api/projects/:owner/:number/tracker-links", { owner, number }));
}

/** Removes a link. The server answers 404 for a link the caller did not create. */
export function deleteTrackerLink(id: string): Promise<void> {
  return request("DELETE", path("/api/tracker-links/:id", { id }));
}

/** The trackers this server is set up for, and the accounts the signed-in person has linked. */
export function trackerAccounts(): Promise<{ configured: TrackerProviderName[]; accounts: TrackerAccountView[] }> {
  return request("GET", "/api/tracker/accounts");
}

/** Unlinks the signed-in person's account for one tracker. */
export function unlinkTracker(provider: TrackerProviderName): Promise<void> {
  return request("DELETE", path("/api/tracker/accounts/:provider", { provider }));
}
