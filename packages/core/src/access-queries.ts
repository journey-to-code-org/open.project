// GraphQL documents for repository access checks. Validated by schema.test.ts.

/** The viewer's permission on a repository node. A null node, or a null viewerPermission, is no access (critic 1 D3). */
export const REPO_VIEWER_PERMISSION = /* GraphQL */ `
  query RepoViewerPermission($id: ID!) {
    node(id: $id) {
      ... on Repository {
        id
        viewerPermission
      }
    }
  }
`;
