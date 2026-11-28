// GraphQL documents for GitHub Projects V2.
// https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects

const PROJECT_SUMMARY = /* GraphQL */ `
  fragment ProjectSummary on ProjectV2 {
    id
    number
    title
    url
    closed
  }
`;

const ITEM = /* GraphQL */ `
  fragment Item on ProjectV2Item {
    id
    type
    fieldValueByName(name: "Status") {
      ... on ProjectV2ItemFieldSingleSelectValue {
        optionId
        name
      }
    }
    content {
      ... on DraftIssue {
        id
        title
        body
      }
      ... on Issue {
        id
        number
        title
        url
        state
        repository {
          nameWithOwner
        }
      }
      ... on PullRequest {
        id
        number
        title
        url
        state
        repository {
          nameWithOwner
        }
      }
    }
  }
`;

export const LIST_PROJECTS = /* GraphQL */ `
  ${PROJECT_SUMMARY}
  query ListProjects($owner: String!) {
    repositoryOwner(login: $owner) {
      ... on Organization {
        projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            ...ProjectSummary
          }
        }
      }
      ... on User {
        projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            ...ProjectSummary
          }
        }
      }
    }
  }
`;

export const FIND_PROJECT = /* GraphQL */ `
  query FindProject($owner: String!, $number: Int!) {
    repositoryOwner(login: $owner) {
      ... on Organization {
        projectV2(number: $number) {
          id
        }
      }
      ... on User {
        projectV2(number: $number) {
          id
        }
      }
    }
  }
`;

export const GET_PROJECT = /* GraphQL */ `
  ${PROJECT_SUMMARY}
  ${ITEM}
  query GetProject($id: ID!, $after: String) {
    node(id: $id) {
      ... on ProjectV2 {
        ...ProjectSummary
        owner {
          ... on Organization {
            login
          }
          ... on User {
            login
          }
        }
        field(name: "Status") {
          ... on ProjectV2SingleSelectField {
            id
            options {
              id
              name
            }
          }
        }
        items(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ...Item
          }
        }
      }
    }
  }
`;

export const PROJECT_OWNER = /* GraphQL */ `
  query ProjectOwner($id: ID!) {
    node(id: $id) {
      ... on ProjectV2 {
        id
        owner {
          ... on Organization {
            login
          }
          ... on User {
            login
          }
        }
      }
    }
  }
`;

export const GET_ITEM = /* GraphQL */ `
  ${ITEM}
  query GetItem($id: ID!) {
    node(id: $id) {
      ... on ProjectV2Item {
        ...Item
        project {
          id
          title
          url
        }
      }
    }
  }
`;

export const ADD_DRAFT = /* GraphQL */ `
  ${ITEM}
  mutation AddDraft($projectId: ID!, $title: String!, $body: String) {
    addProjectV2DraftIssue(input: { projectId: $projectId, title: $title, body: $body }) {
      projectItem {
        ...Item
      }
    }
  }
`;

export const REPOSITORY_ID = /* GraphQL */ `
  query RepositoryId($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      id
    }
  }
`;

export const CONVERT_DRAFT = /* GraphQL */ `
  ${ITEM}
  mutation ConvertDraft($itemId: ID!, $repositoryId: ID!) {
    convertProjectV2DraftIssueItemToIssue(input: { itemId: $itemId, repositoryId: $repositoryId }) {
      item {
        ...Item
      }
    }
  }
`;

export const SET_STATUS = /* GraphQL */ `
  mutation SetStatus($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(
      input: {
        projectId: $projectId
        itemId: $itemId
        fieldId: $fieldId
        value: { singleSelectOptionId: $optionId }
      }
    ) {
      projectV2Item {
        id
      }
    }
  }
`;
