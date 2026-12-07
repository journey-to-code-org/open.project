// GraphQL documents for GitHub Projects V2.
// https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects
// Every field and input name below is checked against packages/core/schema/github.graphql by schema.test.ts.

const PROJECT_SUMMARY = /* GraphQL */ `
  fragment ProjectSummary on ProjectV2 {
    id
    number
    title
    url
    closed
  }
`;

const OWNER_LOGIN = /* GraphQL */ `
  owner {
    ... on Organization {
      login
    }
    ... on User {
      login
    }
  }
`;

const PAGE_INFO = /* GraphQL */ `
  pageInfo {
    hasNextPage
    endCursor
  }
`;

// Iteration fields list the current and upcoming iterations and, separately, the completed ones (schema:26417).
// Completed iterations are read in full, so items in them keep their iteration on Sprint.
const FIELD_CONFIG = /* GraphQL */ `
  fragment FieldConfig on ProjectV2FieldConfiguration {
    ... on ProjectV2Field {
      id
      name
      dataType
    }
    ... on ProjectV2SingleSelectField {
      id
      name
      dataType
      options {
        id
        name
      }
    }
    ... on ProjectV2MultiSelectField {
      id
      name
      dataType
      options: multiSelectOptions {
        id
        name
      }
    }
    ... on ProjectV2IterationField {
      id
      name
      dataType
      configuration {
        completedIterations {
          id
          title
          startDate
          duration
        }
        iterations {
          id
          title
          startDate
          duration
        }
      }
    }
  }
`;

// One item field value. Shared by the Item fragment and the per-item follow-up page (ITEM_FIELD_VALUES).
const FIELD_VALUE_NODES = /* GraphQL */ `
  nodes {
    ... on ProjectV2ItemFieldTextValue {
      text
      field {
        ... on ProjectV2FieldCommon {
          id
          name
          dataType
        }
      }
    }
    ... on ProjectV2ItemFieldNumberValue {
      number
      field {
        ... on ProjectV2FieldCommon {
          id
          name
          dataType
        }
      }
    }
    ... on ProjectV2ItemFieldDateValue {
      date
      field {
        ... on ProjectV2FieldCommon {
          id
          name
          dataType
        }
      }
    }
    ... on ProjectV2ItemFieldSingleSelectValue {
      optionId
      name
      field {
        ... on ProjectV2FieldCommon {
          id
          name
          dataType
        }
      }
    }
    ... on ProjectV2ItemFieldIterationValue {
      iterationId
      title
      field {
        ... on ProjectV2FieldCommon {
          id
          name
          dataType
        }
      }
    }
    ... on ProjectV2ItemFieldMultiSelectValue {
      value
      options {
        id
        name
      }
      field {
        ... on ProjectV2FieldCommon {
          id
          name
          dataType
        }
      }
    }
  }
`;

// assignees(first: 20): GitHub allows at most 10 assignees per issue or pull request (GitHub Docs). setAssignees reads the full list.
const ITEM = /* GraphQL */ `
  fragment Item on ProjectV2Item {
    id
    type
    isArchived
    createdAt
    updatedAt
    fieldValueByName(name: "Status") {
      ... on ProjectV2ItemFieldSingleSelectValue {
        optionId
        name
      }
    }
    fieldValues(first: 100) {
      ${PAGE_INFO}
      ${FIELD_VALUE_NODES}
    }
    content {
      ... on DraftIssue {
        id
        title
        body
        assignees(first: 20) {
          nodes {
            id
            login
          }
        }
      }
      ... on Issue {
        id
        number
        title
        url
        issueState: state
        closedAt
        repository {
          nameWithOwner
        }
        assignees(first: 20) {
          nodes {
            id
            login
          }
        }
        labels(first: 20) {
          nodes {
            id
            name
            color
          }
        }
        milestone {
          number
          title
        }
      }
      ... on PullRequest {
        id
        number
        title
        url
        prState: state
        closedAt
        mergedAt
        repository {
          nameWithOwner
        }
        assignees(first: 20) {
          nodes {
            id
            login
          }
        }
        labels(first: 20) {
          nodes {
            id
            name
            color
          }
        }
        milestone {
          number
          title
        }
      }
    }
  }
`;

export const LIST_PROJECTS = /* GraphQL */ `
  ${PROJECT_SUMMARY}
  query ListProjects($owner: String!, $after: String) {
    repositoryOwner(login: $owner) {
      ... on Organization {
        projectsV2(first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
          ${PAGE_INFO}
          nodes {
            ...ProjectSummary
          }
        }
      }
      ... on User {
        projectsV2(first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
          ${PAGE_INFO}
          nodes {
            ...ProjectSummary
          }
        }
      }
    }
  }
`;

export const OWNER_ID = /* GraphQL */ `
  query OwnerId($owner: String!) {
    repositoryOwner(login: $owner) {
      id
    }
  }
`;

export const CREATE_PROJECT = /* GraphQL */ `
  ${PROJECT_SUMMARY}
  mutation CreateProject($ownerId: ID!, $title: String!) {
    createProjectV2(input: { ownerId: $ownerId, title: $title }) {
      projectV2 {
        ...ProjectSummary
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

export const FIND_PROJECT_DETAIL = /* GraphQL */ `
  ${PROJECT_SUMMARY}
  query FindProjectDetail($owner: String!, $number: Int!) {
    repositoryOwner(login: $owner) {
      ... on Organization {
        projectV2(number: $number) {
          ...ProjectSummary
          ${OWNER_LOGIN}
        }
      }
      ... on User {
        projectV2(number: $number) {
          ...ProjectSummary
          ${OWNER_LOGIN}
        }
      }
    }
  }
`;

export const GET_PROJECT = /* GraphQL */ `
  ${PROJECT_SUMMARY}
  ${FIELD_CONFIG}
  ${ITEM}
  query GetProject($id: ID!, $after: String, $archivedStates: [ProjectV2ItemArchivedState!]) {
    node(id: $id) {
      ... on ProjectV2 {
        ...ProjectSummary
        public
        ${OWNER_LOGIN}
        field(name: "Status") {
          ... on ProjectV2SingleSelectField {
            id
            options {
              id
              name
            }
          }
        }
        fields(first: 100) {
          ${PAGE_INFO}
          nodes {
            ...FieldConfig
          }
        }
        items(first: 100, after: $after, archivedStates: $archivedStates) {
          ${PAGE_INFO}
          nodes {
            ...Item
          }
        }
      }
    }
  }
`;

/** A project's fields, paged: the fields-only read, and the rest of the fields after GET_PROJECT's first 100. */
export const PROJECT_FIELDS = /* GraphQL */ `
  ${FIELD_CONFIG}
  query ProjectFields($id: ID!, $after: String) {
    node(id: $id) {
      ... on ProjectV2 {
        fields(first: 100, after: $after) {
          ${PAGE_INFO}
          nodes {
            ...FieldConfig
          }
        }
      }
    }
  }
`;

/** Pages the rest of one item's field values when it has more than the first 100 (Item fragment). */
export const ITEM_FIELD_VALUES = /* GraphQL */ `
  query ItemFieldValues($id: ID!, $after: String) {
    node(id: $id) {
      ... on ProjectV2Item {
        fieldValues(first: 100, after: $after) {
          ${PAGE_INFO}
          ${FIELD_VALUE_NODES}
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
        ${OWNER_LOGIN}
      }
    }
  }
`;

/**
 * A project's id, number, title and owner login, read as the caller, with no fields or items. The owner is a
 * ProjectV2Owner (schema:26560): an Organization or a User, and both carry a login.
 */
export const GET_PROJECT_SUMMARY = /* GraphQL */ `
  query GetProjectSummary($id: ID!) {
    node(id: $id) {
      ... on ProjectV2 {
        id
        number
        title
        owner {
          __typename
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

/** ProjectV2.public (schema:25355) and ProjectV2.viewerCanUpdate (schema:25451), read as the caller. */
export const PROJECT_ACCESS = /* GraphQL */ `
  query ProjectAccess($id: ID!) {
    node(id: $id) {
      ... on ProjectV2 {
        id
        public
        viewerCanUpdate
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

export const UPDATE_PROJECT = /* GraphQL */ `
  ${PROJECT_SUMMARY}
  mutation UpdateProject($projectId: ID!, $title: String, $shortDescription: String, $readme: String, $closed: Boolean) {
    updateProjectV2(
      input: { projectId: $projectId, title: $title, shortDescription: $shortDescription, readme: $readme, closed: $closed }
    ) {
      projectV2 {
        ...ProjectSummary
      }
    }
  }
`;

export const ADD_DRAFT = /* GraphQL */ `
  ${ITEM}
  mutation AddDraft($projectId: ID!, $title: String!, $body: String, $assigneeIds: [ID!]) {
    addProjectV2DraftIssue(input: { projectId: $projectId, title: $title, body: $body, assigneeIds: $assigneeIds }) {
      projectItem {
        ...Item
      }
    }
  }
`;

/** Title, body and the full assignee list of a draft. Drafts have no add or remove mutation (schema:43985). */
export const UPDATE_DRAFT = /* GraphQL */ `
  mutation UpdateDraft($draftId: ID!, $title: String, $body: String, $assigneeIds: [ID!]) {
    updateProjectV2DraftIssue(input: { draftIssueId: $draftId, title: $title, body: $body, assigneeIds: $assigneeIds }) {
      draftIssue {
        id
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

export const ADD_ITEM_BY_ID = /* GraphQL */ `
  ${ITEM}
  mutation AddItemById($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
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

export const SET_FIELD_VALUE = /* GraphQL */ `
  mutation SetFieldValue($projectId: ID!, $itemId: ID!, $fieldId: ID!, $value: ProjectV2FieldValue!) {
    updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: $value }) {
      projectV2Item {
        id
      }
    }
  }
`;

export const CLEAR_FIELD_VALUE = /* GraphQL */ `
  mutation ClearFieldValue($projectId: ID!, $itemId: ID!, $fieldId: ID!) {
    clearProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId }) {
      projectV2Item {
        id
      }
    }
  }
`;

export const ARCHIVE_ITEM = /* GraphQL */ `
  mutation ArchiveItem($projectId: ID!, $itemId: ID!) {
    archiveProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) {
      item {
        id
      }
    }
  }
`;

export const UNARCHIVE_ITEM = /* GraphQL */ `
  mutation UnarchiveItem($projectId: ID!, $itemId: ID!) {
    unarchiveProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) {
      item {
        id
      }
    }
  }
`;

export const DELETE_ITEM = /* GraphQL */ `
  mutation DeleteItem($projectId: ID!, $itemId: ID!) {
    deleteProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) {
      deletedItemId
    }
  }
`;

/** `afterId` null moves the item to the top (UpdateProjectV2ItemPositionInput, schema). */
export const MOVE_ITEM = /* GraphQL */ `
  mutation MoveItem($projectId: ID!, $itemId: ID!, $afterId: ID) {
    updateProjectV2ItemPosition(input: { projectId: $projectId, itemId: $itemId, afterId: $afterId }) {
      items(first: 1) {
        nodes {
          id
        }
      }
    }
  }
`;

/**
 * Field creation. The gateway sends singleSelectOptions or multiSelectOptions for those types and
 * iterationConfiguration for ITERATION (schema:5992, 26430-26439). Each option's description is "" when absent.
 */
export const CREATE_FIELD = /* GraphQL */ `
  ${FIELD_CONFIG}
  mutation CreateField(
    $projectId: ID!
    $dataType: ProjectV2CustomFieldType!
    $name: String!
    $singleSelectOptions: [ProjectV2SingleSelectFieldOptionInput!]
    $multiSelectOptions: [ProjectV2MultiSelectFieldOptionInput!]
    $iterationConfiguration: ProjectV2IterationFieldConfigurationInput
  ) {
    createProjectV2Field(
      input: {
        projectId: $projectId
        dataType: $dataType
        name: $name
        singleSelectOptions: $singleSelectOptions
        multiSelectOptions: $multiSelectOptions
        iterationConfiguration: $iterationConfiguration
      }
    ) {
      projectV2Field {
        ...FieldConfig
      }
    }
  }
`;

export const RENAME_FIELD = /* GraphQL */ `
  mutation RenameField($fieldId: ID!, $name: String!) {
    updateProjectV2Field(input: { fieldId: $fieldId, name: $name }) {
      projectV2Field {
        ... on ProjectV2FieldCommon {
          id
          name
        }
      }
    }
  }
`;

export const DELETE_FIELD = /* GraphQL */ `
  mutation DeleteField($fieldId: ID!) {
    deleteProjectV2Field(input: { fieldId: $fieldId }) {
      clientMutationId
    }
  }
`;

/** The field's data type, read before a rename or delete so built-in fields can be refused (ProjectV2FieldType, schema:25727). */
export const FIELD_DATA_TYPE = /* GraphQL */ `
  query FieldDataType($id: ID!) {
    node(id: $id) {
      ... on ProjectV2FieldCommon {
        id
        dataType
      }
    }
  }
`;

export const VIEWER = /* GraphQL */ `
  query Viewer {
    viewer {
      id
    }
  }
`;

export const ASSIGN_DRAFT = /* GraphQL */ `
  mutation AssignDraft($draftId: ID!, $assigneeIds: [ID!]!) {
    updateProjectV2DraftIssue(input: { draftIssueId: $draftId, assigneeIds: $assigneeIds }) {
      draftIssue {
        id
      }
    }
  }
`;

export const ADD_ASSIGNEES = /* GraphQL */ `
  mutation AddAssignees($assignableId: ID!, $assigneeIds: [ID!]!) {
    addAssigneesToAssignable(input: { assignableId: $assignableId, assigneeIds: $assigneeIds }) {
      clientMutationId
    }
  }
`;

/** The assignees of a draft, issue or pull request, paged (DraftIssue.assignees, Issue.assignees, PullRequest.assignees). */
export const CONTENT_ASSIGNEES = /* GraphQL */ `
  query ContentAssignees($id: ID!, $after: String) {
    node(id: $id) {
      ... on DraftIssue {
        assignees(first: 100, after: $after) {
          ${PAGE_INFO}
          nodes {
            id
            login
          }
        }
      }
      ... on Issue {
        assignees(first: 100, after: $after) {
          ${PAGE_INFO}
          nodes {
            id
            login
          }
        }
      }
      ... on PullRequest {
        assignees(first: 100, after: $after) {
          ${PAGE_INFO}
          nodes {
            id
            login
          }
        }
      }
    }
  }
`;

/** Replaces an issue's assignees with the full list (UpdateIssueInput.assigneeIds replaces the list). */
export const SET_ASSIGNEES_CONTENT = /* GraphQL */ `
  mutation SetAssigneesContent($id: ID!, $assigneeIds: [ID!]) {
    updateIssue(input: { id: $id, assigneeIds: $assigneeIds }) {
      issue {
        id
      }
    }
  }
`;

/** Replaces a pull request's assignees with the full list (UpdatePullRequestInput.assigneeIds). */
export const SET_ASSIGNEES_PULL = /* GraphQL */ `
  mutation SetAssigneesPull($pullRequestId: ID!, $assigneeIds: [ID!]) {
    updatePullRequest(input: { pullRequestId: $pullRequestId, assigneeIds: $assigneeIds }) {
      pullRequest {
        id
      }
    }
  }
`;
