// AccessGateway: the viewer's permission on a repository, read through the node query (DESIGN.md 3.1, 2.3, D31).
import { REPO_VIEWER_PERMISSION } from "./access-queries";
import { nullIfNotFound } from "./graphql";
import type { GraphQLFn } from "./types";

export class AccessGateway {
  constructor(private readonly gql: GraphQLFn) {}

  /** viewerPermission for the repository node; null means no access, including GitHub's NOT_FOUND for the node. */
  async repositoryPermission(repoNodeId: string): Promise<string | null> {
    const data = await nullIfNotFound(() =>
      this.gql<{ node: { viewerPermission?: string | null } | null }>(REPO_VIEWER_PERMISSION, { id: repoNodeId }),
    );
    return data?.node?.viewerPermission ?? null;
  }

  /** A null node is no access (critic 1 D3). */
  async canReadRepository(repoNodeId: string): Promise<boolean> {
    return (await this.repositoryPermission(repoNodeId)) !== null;
  }
}
