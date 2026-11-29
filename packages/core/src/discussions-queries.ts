// GraphQL documents for Discussions, categories, comments, poll votes and answers (DESIGN.md 3.1, 4.1).
// Field choices: isAnswered (schema:8395), comments.totalCount, poll != null (schema:8427, critic 1 A9).
// schema.test.ts validates every document here against packages/core/schema/github.graphql.

const CATEGORY_FIELDS = /* GraphQL */ `
  fragment CategoryFields on DiscussionCategory {
    id
    name
    emoji
    isAnswerable
  }
`;

const DISCUSSION_SUMMARY = /* GraphQL */ `
  fragment DiscussionSummaryFields on Discussion {
    id
    number
    title
    url
    closed
    isAnswered
    updatedAt
    author {
      login
    }
    category {
      ...CategoryFields
    }
    comments {
      totalCount
    }
    poll {
      id
    }
  }
`;

const DISCUSSION_DETAIL = /* GraphQL */ `
  fragment DiscussionDetailFields on Discussion {
    ...DiscussionSummaryFields
    body
    poll {
      id
      question
      totalVoteCount
      viewerHasVoted
      viewerCanVote
      options(first: 20) {
        nodes {
          id
          option
          totalVoteCount
          viewerHasVoted
        }
      }
    }
    discussionComments: comments(first: 50) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        ...DiscussionThreadFields
      }
    }
  }
`;

const DISCUSSION_COMMENT_FIELDS = /* GraphQL */ `
  fragment DiscussionCommentFields on DiscussionComment {
    id
    author {
      login
    }
    body
    createdAt
    url
  }
`;

/** A top-level comment with its first 20 replies (DiscussionComment.replies, schema:8694). Replies have no replies. */
const DISCUSSION_THREAD_FIELDS = /* GraphQL */ `
  fragment DiscussionThreadFields on DiscussionComment {
    ...DiscussionCommentFields
    isAnswer
    replies(first: 20) {
      totalCount
      nodes {
        ...DiscussionCommentFields
      }
    }
  }
`;

/** Discussions are enabled per repository. Checked before every other discussion call. */
export const DISCUSSIONS_ENABLED = /* GraphQL */ `
  query DiscussionsEnabled($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      hasDiscussionsEnabled
    }
  }
`;

/**
 * For id-based writes: the enabled flag of the repository a node belongs to. Repository ids, discussion
 * ids, comment ids and poll option ids all resolve; the other fields are null for the other types.
 */
export const DISCUSSIONS_ENABLED_FOR_NODE = /* GraphQL */ `
  query DiscussionsEnabledForNode($id: ID!) {
    node(id: $id) {
      ... on Repository {
        hasDiscussionsEnabled
      }
      ... on Discussion {
        repository {
          hasDiscussionsEnabled
        }
      }
      ... on DiscussionComment {
        discussion {
          repository {
            hasDiscussionsEnabled
          }
        }
      }
      ... on DiscussionPollOption {
        poll {
          discussion {
            repository {
              hasDiscussionsEnabled
            }
          }
        }
      }
    }
  }
`;

export const DISCUSSION_CATEGORIES = /* GraphQL */ `
  query DiscussionCategories($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      discussionCategories(first: 50) {
        nodes {
          ...CategoryFields
        }
      }
    }
  }
  ${CATEGORY_FIELDS}
`;

export const LIST_DISCUSSIONS = /* GraphQL */ `
  query ListDiscussions(
    $owner: String!
    $name: String!
    $first: Int!
    $after: String
    $categoryId: ID
    $answered: Boolean
    $states: [DiscussionState!]
  ) {
    repository(owner: $owner, name: $name) {
      discussions(
        first: $first
        after: $after
        categoryId: $categoryId
        answered: $answered
        states: $states
        orderBy: { field: UPDATED_AT, direction: DESC }
      ) {
        nodes {
          ...DiscussionSummaryFields
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
  ${CATEGORY_FIELDS}
  ${DISCUSSION_SUMMARY}
`;

export const GET_DISCUSSION = /* GraphQL */ `
  query GetDiscussion($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      discussion(number: $number) {
        ...DiscussionDetailFields
      }
    }
  }
  ${CATEGORY_FIELDS}
  ${DISCUSSION_SUMMARY}
  ${DISCUSSION_DETAIL}
  ${DISCUSSION_COMMENT_FIELDS}
  ${DISCUSSION_THREAD_FIELDS}
`;

/** The same detail by node id. A node that is not a discussion comes back as an empty object. */
export const GET_DISCUSSION_BY_ID = /* GraphQL */ `
  query GetDiscussionById($id: ID!) {
    node(id: $id) {
      ... on Discussion {
        ...DiscussionDetailFields
        repository {
          nameWithOwner
        }
      }
    }
  }
  ${CATEGORY_FIELDS}
  ${DISCUSSION_SUMMARY}
  ${DISCUSSION_DETAIL}
  ${DISCUSSION_COMMENT_FIELDS}
  ${DISCUSSION_THREAD_FIELDS}
`;

/** One page of a discussion's top-level comments, after the detail's first 50. */
export const DISCUSSION_COMMENTS = /* GraphQL */ `
  query DiscussionComments($id: ID!, $first: Int!, $after: String) {
    node(id: $id) {
      ... on Discussion {
        comments(first: $first, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ...DiscussionThreadFields
          }
        }
      }
    }
  }
  ${DISCUSSION_COMMENT_FIELDS}
  ${DISCUSSION_THREAD_FIELDS}
`;

export const CREATE_DISCUSSION = /* GraphQL */ `
  mutation CreateDiscussion($input: CreateDiscussionInput!) {
    createDiscussion(input: $input) {
      discussion {
        ...DiscussionSummaryFields
      }
    }
  }
  ${CATEGORY_FIELDS}
  ${DISCUSSION_SUMMARY}
`;

export const ADD_DISCUSSION_COMMENT = /* GraphQL */ `
  mutation AddDiscussionComment($input: AddDiscussionCommentInput!) {
    addDiscussionComment(input: $input) {
      comment {
        ...DiscussionCommentFields
      }
    }
  }
  ${DISCUSSION_COMMENT_FIELDS}
`;

/** No un-vote route exists (DESIGN.md D14). */
export const ADD_POLL_VOTE = /* GraphQL */ `
  mutation AddPollVote($input: AddDiscussionPollVoteInput!) {
    addDiscussionPollVote(input: $input) {
      pollOption {
        id
      }
    }
  }
`;

export const MARK_ANSWER = /* GraphQL */ `
  mutation MarkAnswer($input: MarkDiscussionCommentAsAnswerInput!) {
    markDiscussionCommentAsAnswer(input: $input) {
      discussion {
        id
      }
    }
  }
`;

export const CLOSE_DISCUSSION = /* GraphQL */ `
  mutation CloseDiscussion($input: CloseDiscussionInput!) {
    closeDiscussion(input: $input) {
      discussion {
        id
      }
    }
  }
`;

export const REOPEN_DISCUSSION = /* GraphQL */ `
  mutation ReopenDiscussion($input: ReopenDiscussionInput!) {
    reopenDiscussion(input: $input) {
      discussion {
        id
      }
    }
  }
`;
