/** REST access for identities that need it (milestones, file patches, delivery API). Contract stub. */

export interface RestResponse<T> {
  status: number;
  data: T;
  headers: Record<string, string | undefined>;
}

/** A REST call, e.g. `octokit.request`. Route is "METHOD /path" in Octokit style. */
export type RestFn = <T = unknown>(route: string, params?: Record<string, unknown>) => Promise<RestResponse<T>>;

/** GitHub REST failure. `retryAfterSec` is set for secondary limits (403 with Retry-After). */
export class GitHubRequestError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfterSec?: number,
  ) {
    super(message);
    this.name = "GitHubRequestError";
  }
}
