/** One issue or discussion comment, read as the caller (tracker comment sync, ADR 0012 amendment). */
export const COMMENT_BY_ID = /* GraphQL */ `
  query CommentById($id: ID!) {
    node(id: $id) {
      __typename
      ... on IssueComment {
        body
        url
      }
      ... on DiscussionComment {
        body
        url
      }
    }
  }
`;
