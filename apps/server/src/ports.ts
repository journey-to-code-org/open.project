import type { ProjectGateway } from "@open-project/core";

/** The slice of GitHub the HTTP layer needs. `GitHub` implements it; tests fake it. */
export interface GitHubPort {
  authorizeUrl(state: string): string;
  completeLogin(code: string): Promise<{ githubId: number; login: string }>;
  gatewayForUser(githubId: number): Promise<ProjectGateway>;
  installationIdForOwner(owner: string): Promise<number | null>;
}
