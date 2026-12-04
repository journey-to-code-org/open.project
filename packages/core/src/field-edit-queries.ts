// GraphQL documents for editing an existing field's options (D21) and iterations (D47).
// updateProjectV2Field replaces the whole list it is given (UpdateProjectV2FieldInput: singleSelectOptions,
// multiSelectOptions, iterationConfiguration). An entry sent with its id keeps its identity, so item values stay;
// an entry left out is removed, and every item value that used it is cleared. field-edit.ts builds the list.

/** The field as an editor needs it: every option with colour and description, and every iteration, completed too. */
export const FIELD_FOR_EDIT = /* GraphQL */ `
  query FieldForEdit($id: ID!) {
    node(id: $id) {
      ... on ProjectV2Field {
        id
        name
        dataType
        isIssueField
        project {
          id
        }
      }
      ... on ProjectV2SingleSelectField {
        id
        name
        dataType
        isIssueField
        project {
          id
        }
        options {
          id
          name
          color
          description
        }
      }
      ... on ProjectV2MultiSelectField {
        id
        name
        dataType
        isIssueField
        project {
          id
        }
        options: multiSelectOptions {
          id
          name
          color
          description
        }
      }
      ... on ProjectV2IterationField {
        id
        name
        dataType
        isIssueField
        project {
          id
        }
        configuration {
          duration
          iterations {
            id
            title
            startDate
            duration
          }
          completedIterations {
            id
            title
            startDate
            duration
          }
        }
      }
    }
  }
`;

/** Only the variable for the field's own type is sent; an unset variable leaves that input key out. */
export const UPDATE_FIELD_OPTIONS = /* GraphQL */ `
  mutation UpdateFieldOptions(
    $fieldId: ID!
    $singleSelectOptions: [ProjectV2SingleSelectFieldOptionInput!]
    $multiSelectOptions: [ProjectV2MultiSelectFieldOptionInput!]
  ) {
    updateProjectV2Field(
      input: { fieldId: $fieldId, singleSelectOptions: $singleSelectOptions, multiSelectOptions: $multiSelectOptions }
    ) {
      projectV2Field {
        ... on ProjectV2FieldCommon {
          id
        }
      }
    }
  }
`;

export const UPDATE_FIELD_ITERATIONS = /* GraphQL */ `
  mutation UpdateFieldIterations($fieldId: ID!, $iterationConfiguration: ProjectV2IterationFieldConfigurationInput!) {
    updateProjectV2Field(input: { fieldId: $fieldId, iterationConfiguration: $iterationConfiguration }) {
      projectV2Field {
        ... on ProjectV2FieldCommon {
          id
        }
      }
    }
  }
`;
