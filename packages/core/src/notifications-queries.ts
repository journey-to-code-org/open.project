/**
 * What a notification is about, read as the person it is for (ADR 0015). A comment resolves to the discussion or pull
 * request it belongs to. GitHub returns a null node for something the caller cannot read, and then nothing is sent.
 */
export const NOTIFICATION_SUBJECT = /* GraphQL */ `
  query NotificationSubject($id: ID!) {
    node(id: $id) {
      __typename
      ... on Issue {
        number
        title
        repository {
          nameWithOwner
          visibility
        }
      }
      ... on PullRequest {
        number
        title
        repository {
          nameWithOwner
          visibility
        }
      }
      ... on Discussion {
        number
        title
        repository {
          nameWithOwner
          visibility
        }
      }
      ... on DiscussionComment {
        discussion {
          number
          title
          repository {
            nameWithOwner
            visibility
          }
        }
      }
      ... on PullRequestReviewComment {
        pullRequest {
          number
          title
          repository {
            nameWithOwner
            visibility
          }
        }
      }
    }
  }
`;
