// GraphQL documents for repositories, labels, milestones, org members, files, refs, checks and deployments.
// schema.test.ts validates every document here against packages/core/schema/github.graphql.
// Milestone writes are REST only (DESIGN.md D15); see repos.ts.

const REPO_FIELDS = /* GraphQL */ `
  fragment RepoFields on Repository {
    id
    name
    nameWithOwner
    owner {
      login
    }
    visibility
    isArchived
    viewerPermission
    hasDiscussionsEnabled
    hasIssuesEnabled
    defaultBranchRef {
      name
    }
  }
`;

const LABEL_FIELDS = /* GraphQL */ `
  fragment LabelFields on Label {
    id
    name
    color
    description
  }
`;

export const REPO_INFO = /* GraphQL */ `
  query RepoInfo($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      ...RepoFields
    }
  }
  ${REPO_FIELDS}
`;

export const LIST_REPOS = /* GraphQL */ `
  query ListRepos($owner: String!, $after: String) {
    repositoryOwner(login: $owner) {
      repositories(first: 100, after: $after, orderBy: { field: NAME, direction: ASC }) {
        nodes {
          ...RepoFields
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
  ${REPO_FIELDS}
`;

/** One page of a repository's labels, by name. RepoGateway.listLabels follows endCursor. */
export const LIST_LABELS = /* GraphQL */ `
  query ListLabels($repoId: ID!, $first: Int!, $after: String) {
    node(id: $repoId) {
      ... on Repository {
        labels(first: $first, after: $after, orderBy: { field: NAME, direction: ASC }) {
          nodes {
            ...LabelFields
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
  ${LABEL_FIELDS}
`;

/** One label by node id, with the repository it belongs to (Label.repository, schema). */
export const GET_LABEL = /* GraphQL */ `
  query GetLabel($id: ID!) {
    node(id: $id) {
      ... on Label {
        ...LabelFields
        repository {
          id
          nameWithOwner
        }
      }
    }
  }
  ${LABEL_FIELDS}
`;

export const CREATE_LABEL = /* GraphQL */ `
  mutation CreateLabel($input: CreateLabelInput!) {
    createLabel(input: $input) {
      label {
        ...LabelFields
      }
    }
  }
  ${LABEL_FIELDS}
`;

export const UPDATE_LABEL = /* GraphQL */ `
  mutation UpdateLabel($input: UpdateLabelInput!) {
    updateLabel(input: $input) {
      label {
        id
      }
    }
  }
`;

export const DELETE_LABEL = /* GraphQL */ `
  mutation DeleteLabel($input: DeleteLabelInput!) {
    deleteLabel(input: $input) {
      clientMutationId
    }
  }
`;

export const LIST_MILESTONES = /* GraphQL */ `
  query ListMilestones($owner: String!, $name: String!, $states: [MilestoneState!], $first: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      milestones(first: $first, after: $after, states: $states) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          number
          title
          state
          dueOn
          description
          openIssueCount
          closedIssueCount
        }
      }
    }
  }
`;

/** Organisation members. membersWithRole takes no query argument (schema:22072-22086), so callers filter. */
export const ORG_MEMBERS = /* GraphQL */ `
  query OrgMembers($owner: String!, $first: Int!, $after: String) {
    organization(login: $owner) {
      membersWithRole(first: $first, after: $after) {
        nodes {
          id
          login
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

/** Repository assignable users, searchable with `query` (schema:33248). */
export const ASSIGNABLE_USERS = /* GraphQL */ `
  query AssignableUsers($owner: String!, $name: String!, $query: String, $first: Int!) {
    repository(owner: $owner, name: $name) {
      assignableUsers(query: $query, first: $first) {
        nodes {
          id
          login
        }
      }
    }
  }
`;

/** `expression` is "<ref>:<path>". Blob.text is null for binary files and may be cut short (isTruncated). */
export const READ_FILE = /* GraphQL */ `
  query ReadFile($owner: String!, $name: String!, $expression: String!) {
    repository(owner: $owner, name: $name) {
      object(expression: $expression) {
        __typename
        ... on Blob {
          isBinary
          isTruncated
          text
        }
      }
    }
  }
`;

/**
 * Every entry of the default branch's .github/ISSUE_TEMPLATE, in one query (HEAD is the default branch). Tree.entries
 * takes no paging argument. A missing directory gives a null object. Blob.text is null for binary files and may be cut
 * short (isTruncated); RepoGateway.readIntakeTemplates filters on those.
 */
export const READ_INTAKE_TEMPLATES = /* GraphQL */ `
  query ReadIntakeTemplates($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      object(expression: "HEAD:.github/ISSUE_TEMPLATE") {
        __typename
        ... on Tree {
          entries {
            name
            object {
              __typename
              ... on Blob {
                isBinary
                isTruncated
                text
              }
            }
          }
        }
      }
    }
  }
`;

/** One label of a repository, by its exact name. `label` is null when the repository has no label with that name. */
export const REPO_LABEL_ID = /* GraphQL */ `
  query RepoLabelId($owner: String!, $name: String!, $label: String!) {
    repository(owner: $owner, name: $name) {
      label(name: $label) {
        id
      }
    }
  }
`;

export const REF_OID = /* GraphQL */ `
  query RefOid($owner: String!, $name: String!, $ref: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $ref) {
        target {
          oid
        }
      }
    }
  }
`;

/** Ref.compare (VERIFIED): aheadBy and behindBy of `head` relative to the base ref. */
export const COMPARE_REFS = /* GraphQL */ `
  query CompareRefs($owner: String!, $name: String!, $base: String!, $head: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $base) {
        compare(headRef: $head) {
          aheadBy
          behindBy
        }
      }
    }
  }
`;

/** Check runs and commit statuses at a ref's head commit. */
export const BRANCH_CHECKS = /* GraphQL */ `
  query BranchChecks($owner: String!, $name: String!, $ref: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $ref) {
        target {
          ... on Commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    url
                    checkSuite {
                      app {
                        databaseId
                      }
                    }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

/** A Deployment has latestStatus { state environmentUrl } (schema:7780, 8168, 8159; critic 1 A10). */
export const LIST_DEPLOYMENTS = /* GraphQL */ `
  query ListDeployments($owner: String!, $name: String!, $first: Int!) {
    repository(owner: $owner, name: $name) {
      deployments(first: $first, orderBy: { field: CREATED_AT, direction: DESC }) {
        nodes {
          environment
          createdAt
          latestStatus {
            state
            environmentUrl
          }
        }
      }
    }
  }
`;

/** A release, read by its node id for the Discord release notice (D45). Its repository comes along to check the mapping. */
export const RELEASE_BY_ID = /* GraphQL */ `
  query ReleaseById($id: ID!) {
    node(id: $id) {
      ... on Release {
        id
        name
        tagName
        url
        isDraft
        isPrerelease
        isLatest
        publishedAt
        repository {
          id
        }
      }
    }
  }
`;
