// GraphQL documents for pull requests, reviews, threads, merges and changelog branches.
// Every mutation takes one `input` object, matching GitHub's *Input types in packages/core/schema.
// Operation names are unique so fakeGql (testing.ts) can answer each one.

const PULL_SUMMARY_FIELDS = /* GraphQL */ `
  fragment PullSummaryFields on PullRequest {
    id
    number
    title
    url
    state
    isDraft
    headRefName
    baseRefName
    headRefOid
    isCrossRepository
    reviewDecision
    mergeable
    mergeStateStatus
    updatedAt
    author {
      login
    }
    headRepository {
      nameWithOwner
    }
    statusCheckRollup {
      state
    }
    labels(first: 20) {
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
      nodes {
        id
        login
      }
    }
  }
`;

// Check runs and commit statuses share one union; __typename tells them apart.
const CHECK_CONTEXT_FIELDS = /* GraphQL */ `
  fragment CheckContextFields on StatusCheckRollupContext {
    __typename
    ... on CheckRun {
      name
      conclusion
      status
      detailsUrl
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
`;

const PULL_FILE_FIELDS = /* GraphQL */ `
  fragment PullFileFields on PullRequestChangedFile {
    path
    additions
    deletions
    changeType
    viewerViewedState
  }
`;

const REVIEW_COMMENT_FIELDS = /* GraphQL */ `
  fragment ReviewCommentFields on PullRequestReviewComment {
    id
    body
    createdAt
    url
    author {
      login
    }
  }
`;

// A thread carries its first 50 comments; PullGateway pages the rest (THREAD_COMMENTS_PAGE).
const REVIEW_THREAD_FIELDS = /* GraphQL */ `
  fragment ReviewThreadFields on PullRequestReviewThread {
    id
    path
    line
    isResolved
    isOutdated
    diffSide
    comments(first: 50) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        ...ReviewCommentFields
      }
    }
  }
`;

const PULL_DETAIL_FIELDS = /* GraphQL */ `
  fragment PullDetailFields on PullRequest {
    ...PullSummaryFields
    body
    viewerDidAuthor
    commits {
      totalCount
    }
    repository {
      mergeCommitAllowed
      squashMergeAllowed
      rebaseMergeAllowed
    }
    reviews(first: 1, states: [PENDING]) {
      nodes {
        id
      }
    }
    reviewRequests(first: 20) {
      nodes {
        requestedReviewer {
          ... on User {
            id
            login
          }
          ... on Bot {
            id
            login
          }
          ... on Mannequin {
            id
            login
          }
        }
      }
    }
    latestReviews(first: 20) {
      nodes {
        state
        submittedAt
        author {
          login
        }
      }
    }
    reviewThreads(first: 100) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        ...ReviewThreadFields
      }
    }
    files(first: 100) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        ...PullFileFields
      }
    }
    statusCheckRollup {
      contexts(first: 100) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          ...CheckContextFields
        }
      }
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

export const LIST_PULLS = /* GraphQL */ `
  query ListPulls($owner: String!, $name: String!, $states: [PullRequestState!], $baseRef: String, $first: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequests(
        states: $states
        baseRefName: $baseRef
        first: $first
        after: $after
        orderBy: { field: UPDATED_AT, direction: DESC }
      ) {
        nodes {
          ...PullSummaryFields
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
  ${PULL_SUMMARY_FIELDS}
`;

/**
 * Open PRs from a head branch name into a base. headRefName is a bare branch name, so a fork's branch of the
 * same name matches too; PullGateway.findOpen keeps only PRs whose head is in this repository.
 */
export const FIND_OPEN_PULL = /* GraphQL */ `
  query FindOpenPull($owner: String!, $name: String!, $baseRef: String!, $headRef: String!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequests(states: [OPEN], baseRefName: $baseRef, headRefName: $headRef, first: 20, after: $after) {
        nodes {
          ...PullSummaryFields
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
  ${PULL_SUMMARY_FIELDS}
`;

export const GET_PULL = /* GraphQL */ `
  query GetPull($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        ...PullDetailFields
      }
    }
  }
  ${PULL_DETAIL_FIELDS}
  ${PULL_SUMMARY_FIELDS}
  ${PULL_FILE_FIELDS}
  ${CHECK_CONTEXT_FIELDS}
  ${REVIEW_THREAD_FIELDS}
  ${REVIEW_COMMENT_FIELDS}
`;

export const GET_PULL_BY_ID = /* GraphQL */ `
  query GetPullById($id: ID!) {
    node(id: $id) {
      ... on PullRequest {
        ...PullDetailFields
      }
    }
  }
  ${PULL_DETAIL_FIELDS}
  ${PULL_SUMMARY_FIELDS}
  ${PULL_FILE_FIELDS}
  ${CHECK_CONTEXT_FIELDS}
  ${REVIEW_THREAD_FIELDS}
  ${REVIEW_COMMENT_FIELDS}
`;

/** Later pages of a pull's review threads (the detail carries the first 100). */
export const PULL_THREADS_PAGE = /* GraphQL */ `
  query PullThreadsPage($id: ID!, $after: String) {
    node(id: $id) {
      ... on PullRequest {
        reviewThreads(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ...ReviewThreadFields
          }
        }
      }
    }
  }
  ${REVIEW_THREAD_FIELDS}
  ${REVIEW_COMMENT_FIELDS}
`;

/** Later pages of one review thread's comments (the thread carries the first 50). */
export const THREAD_COMMENTS_PAGE = /* GraphQL */ `
  query ThreadCommentsPage($id: ID!, $after: String) {
    node(id: $id) {
      ... on PullRequestReviewThread {
        comments(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ...ReviewCommentFields
          }
        }
      }
    }
  }
  ${REVIEW_COMMENT_FIELDS}
`;

/** Later pages of a pull's changed files (the detail carries the first 100). */
export const PULL_FILES_PAGE = /* GraphQL */ `
  query PullFilesPage($id: ID!, $after: String) {
    node(id: $id) {
      ... on PullRequest {
        files(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ...PullFileFields
          }
        }
      }
    }
  }
  ${PULL_FILE_FIELDS}
`;

/** Later pages of a pull's head-commit checks (the detail carries the first 100). */
export const PULL_CHECKS_PAGE = /* GraphQL */ `
  query PullChecksPage($id: ID!, $after: String) {
    node(id: $id) {
      ... on PullRequest {
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              ...CheckContextFields
            }
          }
        }
      }
    }
  }
  ${CHECK_CONTEXT_FIELDS}
`;

/** The viewer's pending review on a pull request, and whether the viewer wrote it. */
export const PENDING_REVIEW = /* GraphQL */ `
  query PendingReview($id: ID!) {
    node(id: $id) {
      ... on PullRequest {
        id
        viewerDidAuthor
        reviews(first: 1, states: [PENDING]) {
          nodes {
            id
          }
        }
      }
    }
  }
`;

export const CREATE_PULL = /* GraphQL */ `
  mutation CreatePull($input: CreatePullRequestInput!) {
    createPullRequest(input: $input) {
      pullRequest {
        ...PullSummaryFields
      }
    }
  }
  ${PULL_SUMMARY_FIELDS}
`;

/** The changelog branch's base: the commit at refs/heads/<base> (qualifiedName). */
export const READ_BASE_OID = /* GraphQL */ `
  query ChangelogBaseOid($owner: String!, $name: String!, $ref: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $ref) {
        target {
          ... on Commit {
            oid
          }
        }
      }
    }
  }
`;

/** The changelog file at a commit. Reading at an oid keeps the file and the expected head in step. */
export const READ_FILE_AT_OID = /* GraphQL */ `
  query ChangelogFileAtOid($owner: String!, $name: String!, $oid: GitObjectID!, $path: String!) {
    repository(owner: $owner, name: $name) {
      object(oid: $oid) {
        ... on Commit {
          file(path: $path) {
            object {
              ... on Blob {
                text
                isTruncated
              }
            }
          }
        }
      }
    }
  }
`;

/** Creates refs/heads/<branch>. The name must carry the refs/heads/ prefix (schema:6161-6164). */
export const CREATE_REF = /* GraphQL */ `
  mutation CreateRef($input: CreateRefInput!) {
    createRef(input: $input) {
      ref {
        name
      }
    }
  }
`;

export const CREATE_COMMIT_ON_BRANCH = /* GraphQL */ `
  mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
    createCommitOnBranch(input: $input) {
      commit {
        oid
      }
    }
  }
`;

/** With an event the review is submitted at once. Without one it stays pending for the viewer. */
export const ADD_REVIEW = /* GraphQL */ `
  mutation AddReview($input: AddPullRequestReviewInput!) {
    addPullRequestReview(input: $input) {
      pullRequestReview {
        id
        state
      }
    }
  }
`;

export const SUBMIT_REVIEW = /* GraphQL */ `
  mutation SubmitReview($input: SubmitPullRequestReviewInput!) {
    submitPullRequestReview(input: $input) {
      pullRequestReview {
        id
        state
      }
    }
  }
`;

export const ADD_THREAD = /* GraphQL */ `
  mutation AddThread($input: AddPullRequestReviewThreadInput!) {
    addPullRequestReviewThread(input: $input) {
      thread {
        id
      }
    }
  }
`;

export const REPLY_THREAD = /* GraphQL */ `
  mutation ReplyThread($input: AddPullRequestReviewThreadReplyInput!) {
    addPullRequestReviewThreadReply(input: $input) {
      comment {
        id
      }
    }
  }
`;

export const RESOLVE_THREAD = /* GraphQL */ `
  mutation ResolveThread($input: ResolveReviewThreadInput!) {
    resolveReviewThread(input: $input) {
      thread {
        id
        isResolved
      }
    }
  }
`;

export const UNRESOLVE_THREAD = /* GraphQL */ `
  mutation UnresolveThread($input: UnresolveReviewThreadInput!) {
    unresolveReviewThread(input: $input) {
      thread {
        id
        isResolved
      }
    }
  }
`;

/** union: true keeps existing requests (schema:36512). */
export const REQUEST_REVIEWS = /* GraphQL */ `
  mutation RequestReviews($input: RequestReviewsInput!) {
    requestReviews(input: $input) {
      pullRequest {
        id
      }
    }
  }
`;

export const MARK_READY = /* GraphQL */ `
  mutation MarkReady($input: MarkPullRequestReadyForReviewInput!) {
    markPullRequestReadyForReview(input: $input) {
      pullRequest {
        id
        isDraft
      }
    }
  }
`;

export const CONVERT_TO_DRAFT = /* GraphQL */ `
  mutation ConvertToDraft($input: ConvertPullRequestToDraftInput!) {
    convertPullRequestToDraft(input: $input) {
      pullRequest {
        id
        isDraft
      }
    }
  }
`;

export const UPDATE_BRANCH = /* GraphQL */ `
  mutation UpdateBranch($input: UpdatePullRequestBranchInput!) {
    updatePullRequestBranch(input: $input) {
      pullRequest {
        id
      }
    }
  }
`;

/**
 * Labels and milestone on a pull request (D46). UpdatePullRequestInput takes labelIds, which replaces the label set,
 * and milestoneId, where null clears it (schema: UpdatePullRequestInput). The same rules as UpdateIssueInput.
 */
export const UPDATE_PULL_META = /* GraphQL */ `
  mutation UpdatePullMeta($input: UpdatePullRequestInput!) {
    updatePullRequest(input: $input) {
      pullRequest {
        id
      }
    }
  }
`;

export const CLOSE_PULL = /* GraphQL */ `
  mutation ClosePull($input: ClosePullRequestInput!) {
    closePullRequest(input: $input) {
      pullRequest {
        id
        state
      }
    }
  }
`;

export const REOPEN_PULL = /* GraphQL */ `
  mutation ReopenPull($input: ReopenPullRequestInput!) {
    reopenPullRequest(input: $input) {
      pullRequest {
        id
        state
      }
    }
  }
`;

export const MERGE_PULL = /* GraphQL */ `
  mutation MergePull($input: MergePullRequestInput!) {
    mergePullRequest(input: $input) {
      pullRequest {
        id
        state
        mergedAt
      }
    }
  }
`;

export const PULL_PROJECT_ITEMS = /* GraphQL */ `
  query PullProjectItems($id: ID!) {
    node(id: $id) {
      ... on PullRequest {
        projectItems(first: 50) {
          nodes {
            id
            project {
              id
            }
          }
        }
      }
    }
  }
`;
