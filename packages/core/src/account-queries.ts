/** The signed-in person's own account and the organizations they belong to (the setup checklist). */
export const VIEWER_ACCOUNTS = /* GraphQL */ `
  query ViewerAccounts($first: Int!) {
    viewer {
      login
      organizations(first: $first) {
        nodes {
          login
        }
      }
    }
  }
`;
