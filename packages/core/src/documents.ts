// Every GraphQL document open.project sends, in one place. schema.test.ts validates each
// operation here against the vendored GitHub schema, so a wrong field name fails CI.
// New query modules must be re-exported from this file.
export * from "./queries";
export * from "./repos-queries";
export * from "./issues-queries";
export * from "./pulls-queries";
export * from "./discussions-queries";
export * from "./access-queries";
export * from "./field-edit-queries";
export * from "./notifications-queries";
export * from "./account-queries";
export * from "./comments-queries";
