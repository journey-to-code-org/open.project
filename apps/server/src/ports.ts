import type { ActingGateways } from "@open-project/core";

/**
 * The slice of GitHub the HTTP layer needs. `GitHub` implements it; tests fake it (DESIGN.md 4.4).
 * gatewayForUser is gone: routes call (await forUser(id)).projects and so on (DESIGN.md 4.4).
 */
export interface GitHubPort {
  authorizeUrl(state: string): string;
  completeLogin(code: string): Promise<{ githubId: number; login: string }>;
  /** User token, budgeted (DESIGN.md 2.5). Installation identities never reach this port. */
  forUser(githubId: number): Promise<ActingGateways>;
  installationIdForOwner(owner: string): Promise<number | null>;
  /** Cached 5 minutes, user token only. A null node means no access (DESIGN.md 4.4). */
  viewerCanRead(githubId: number, repositoryNodeId: string): Promise<boolean>;
  /** Live feed: can this user read the content (issue, PR or draft) behind a project item? Cached 5 minutes (DESIGN.md 2.3). */
  contentReadable(githubId: number, contentNodeId: string): Promise<boolean>;
  /** Live feed: can this user still read the project? A failed check closes the stream (DESIGN.md 2.3). */
  projectReadable(githubId: number, projectNodeId: string): Promise<boolean>;
}
