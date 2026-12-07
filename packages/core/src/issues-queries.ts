// GraphQL documents for issues, comments, sub-issues and assignees (DESIGN.md 3.1, 4.1).
// schema.test.ts validates every document here against packages/core/schema/github.graphql.

const ISSUE_SUMMARY = /* GraphQL */ `
  fragment IssueSummaryFields on Issue {
    id
    number
    title
    state
    url
    closedAt
    updatedAt
    # GitHub allows at most 100 labels on an issue or pull request (GitHub Docs), so the list is the whole set. PATCH labelIds replaces
    # the set, so a partial list here would drop the labels the client never saw.
    labels(first: 100) {
      nodes {
        id
        name
        color
        description
      }
    }
    milestone {
      number
      title
    }
    assignees(first: 10) {
      totalCount
      nodes {
        id
        login
      }
    }
  }
`;

const ISSUE_DETAIL = /* GraphQL */ `
  fragment IssueDetailFields on Issue {
    ...IssueSummaryFields
    body
    author {
      login
    }
    parent {
      number
      title
    }
    subIssues(first: 50) {
      nodes {
        ...IssueSummaryFields
      }
    }
    subIssuesSummary {
      completed
      total
    }
    projectItems(first: 20) {
      nodes {
        id
        project {
          id
          title
        }
      }
    }
  }
`;

const COMMENT_FIELDS = /* GraphQL */ `
  fragment CommentFields on IssueComment {
    id
    author {
      login
    }
    body
    createdAt
    url
  }
`;

/** Issues in a repository. labels, milestoneNumber and assignee go in IssueFilters (schema:14772-14813). */
export const LIST_ISSUES = /* GraphQL */ `
  query ListIssues($owner: String!, $name: String!, $first: Int!, $after: String, $states: [IssueState!], $filterBy: IssueFilters) {
    repository(owner: $owner, name: $name) {
      issues(first: $first, after: $after, states: $states, filterBy: $filterBy, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes {
          ...IssueSummaryFields
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
  ${ISSUE_SUMMARY}
`;

export const GET_ISSUE = /* GraphQL */ `
  query GetIssue($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        ...IssueDetailFields
      }
    }
  }
  ${ISSUE_SUMMARY}
  ${ISSUE_DETAIL}
`;

/** Null node when the viewer cannot read the issue. Also returns projectItems, so no separate project document is needed. */
export const GET_ISSUE_BY_ID = /* GraphQL */ `
  query GetIssueById($id: ID!) {
    node(id: $id) {
      ... on Issue {
        ...IssueDetailFields
      }
    }
  }
  ${ISSUE_SUMMARY}
  ${ISSUE_DETAIL}
`;

export const CREATE_ISSUE = /* GraphQL */ `
  mutation CreateIssue($input: CreateIssueInput!) {
    createIssue(input: $input) {
      issue {
        ...IssueSummaryFields
      }
    }
  }
  ${ISSUE_SUMMARY}
`;

export const UPDATE_ISSUE = /* GraphQL */ `
  mutation UpdateIssue($input: UpdateIssueInput!) {
    updateIssue(input: $input) {
      issue {
        id
      }
    }
  }
`;

/** One page of an issue's comments, oldest first. IssueGateway.comments follows pageInfo to the newest. */
export const LIST_COMMENTS = /* GraphQL */ `
  query IssueComments($id: ID!, $first: Int!, $after: String) {
    node(id: $id) {
      ... on Issue {
        comments(first: $first, after: $after) {
          nodes {
            ...CommentFields
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
  ${COMMENT_FIELDS}
`;

export const ADD_COMMENT = /* GraphQL */ `
  mutation AddComment($subjectId: ID!, $body: String!) {
    addComment(input: { subjectId: $subjectId, body: $body }) {
      commentEdge {
        node {
          ...CommentFields
        }
      }
    }
  }
  ${COMMENT_FIELDS}
`;

export const ADD_SUB_ISSUE = /* GraphQL */ `
  mutation AddSubIssue($issueId: ID!, $subIssueId: ID!, $replaceParent: Boolean) {
    addSubIssue(input: { issueId: $issueId, subIssueId: $subIssueId, replaceParent: $replaceParent }) {
      issue {
        id
      }
    }
  }
`;

export const REMOVE_SUB_ISSUE = /* GraphQL */ `
  mutation RemoveSubIssue($issueId: ID!, $subIssueId: ID!) {
    removeSubIssue(input: { issueId: $issueId, subIssueId: $subIssueId }) {
      issue {
        id
      }
    }
  }
`;

/** Replaces the whole assignee set (replaceActorsForAssignable, schema:18683). Drafts use updateProjectV2DraftIssue instead. */
export const REPLACE_ACTORS = /* GraphQL */ `
  mutation ReplaceActors($assignableId: ID!, $actorIds: [ID!]) {
    replaceActorsForAssignable(input: { assignableId: $assignableId, actorIds: $actorIds }) {
      clientMutationId
    }
  }
`;

/** Current assignees, read before a replacement so an expected list can be checked. first: 50 is well above GitHub's limit of 10 assignees per issue or pull request (GitHub Docs); setAssignees refuses a list it cannot read whole. */
export const ISSUE_ASSIGNEES = /* GraphQL */ `
  query IssueAssignees($id: ID!) {
    node(id: $id) {
      ... on Issue {
        assignees(first: 50) {
          totalCount
          nodes {
            id
          }
        }
      }
    }
  }
`;

/**
 * The person's recently updated issues in a repository, newest first, with their bodies, so an intake request can find
 * an issue it already created from the marker in the body (intake: a resend after a failed answer). Read as that person.
 */
export const RECENT_ISSUES_BY = /* GraphQL */ `
  query RecentIssuesBy($owner: String!, $name: String!, $createdBy: String!, $since: DateTime!, $first: Int!) {
    repository(owner: $owner, name: $name) {
      issues(first: $first, orderBy: { field: CREATED_AT, direction: DESC }, filterBy: { createdBy: $createdBy, since: $since }) {
        nodes {
          number
          url
          body
          createdAt
        }
      }
    }
  }
`;
