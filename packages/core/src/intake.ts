// Issue forms: the YAML templates in a repository's .github/ISSUE_TEMPLATE, the check of a client's answers, and the issue
// body GitHub would build from a form. Pure (no I/O), so it runs in Node and the browser. The YAML is read with the `yaml`
// package's parse function only. Nothing here writes to GitHub: the server creates the issue as the client (ADR 0003).
import { parse } from "yaml";
import { InvalidInputError } from "./types";

export type IntakeFieldType = "markdown" | "textarea" | "input" | "dropdown" | "checkboxes";

export interface IntakeOption {
  label: string;
  /** checkboxes only; false for dropdown options */
  required: boolean;
}

export interface IntakeField {
  /** Unique within the template: the YAML id, else a slug of the label, else "field-<index>". */
  id: string;
  type: IntakeFieldType;
  /** "" for markdown. */
  label: string;
  /** "" when none. */
  description: string;
  /** "" when none. */
  placeholder: string;
  /** The default text (input, textarea), or the markdown text (markdown); "" otherwise. */
  value: string;
  /** validations.required; always false for markdown. */
  required: boolean;
  /** dropdown and checkboxes; [] otherwise. */
  options: IntakeOption[];
  /** dropdown only: true lets several options be chosen. */
  multiple: boolean;
}

export interface IntakeTemplate {
  /** The file name without its .yml or .yaml extension. */
  slug: string;
  name: string;
  description: string;
  /** The template's `title`, kept exactly as written (GitHub prefixes often end in a space), or "" when none. */
  titlePrefix: string;
  /** Label names to apply when they exist in the repository. */
  labels: string[];
  /** "owner/number" board references to add the issue to when they resolve. */
  projects: string[];
  /** In the order of the YAML body. */
  fields: IntakeField[];
}

/** What a client sends for one field. input and textarea: a string. dropdown (single): a string. dropdown (multiple) and
 *  checkboxes: the chosen option labels, as a string array. Unknown keys are ignored. */
export type IntakeAnswers = Record<string, string | string[]>;

export type IntakeCheck = { ok: true; title: string; body: string } | { ok: false; errors: Record<string, string> };

type Mapping = Record<string, unknown>;

const FIELD_TYPES = ["markdown", "textarea", "input", "dropdown", "checkboxes"] as const;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ID_MAX = 64;
const PROJECT_PATTERN = /^[A-Za-z0-9_.-]+\/\d+$/;
const NO_RESPONSE = "_No response_";
/** A control character, including a line break: a title is one line of text. */
const CONTROL = /[\u0000-\u001f\u007f]/;

/** GitHub's limit for an issue title: its own error reads "Title is too long (maximum is 256 characters)". */
const ISSUE_TITLE_MAX = 256;

const LIMITS = {
  name: 100,
  description: 500,
  titlePrefix: 200,
  templateLabel: 50,
  templateLabels: 10,
  templateProjects: 10,
  fields: 30,
  fieldLabel: 200,
  options: 100,
  optionLabel: 200,
  title: 200,
  input: 500,
  textarea: 20000,
  body: 60000,
} as const;

const MSG = {
  yaml: "Template YAML could not be read",
  mapping: "Template must be a mapping",
  name: "Template name must be 1 to 100 characters",
  description: "Template description must be 1 to 500 characters",
  title: "Template title must be a string of at most 200 characters",
  titleLine: "Template title must be one line of text",
  labels: "Template labels must be up to 10 names of 1 to 50 characters",
  projects: "Template projects must be owner/number references",
  projectCount: "Template projects must be up to 10 owner/number references",
  body: "Template body must be a list of 1 to 30 fields",
} as const;

const ANSWER = {
  titleRequired: "Enter a title.",
  titleLong: "Use at most 200 characters for the title.",
  titleOneLine: "Use one line of text for the title.",
  required: "This field is required.",
  text: "Enter text.",
  notListed: "Choose only options from the list.",
  requiredOption: "Check every option marked as required.",
  bodyLong: "These answers make the issue too long. Shorten this field.",
} as const;

function fail(message: string): never {
  throw new InvalidInputError(message);
}

/** Field problems name the field by its position in the YAML body, counted from 1. */
function fieldMessage(index: number, problem: string): string {
  return `Template field ${index + 1} ${problem}`;
}

function fieldError(index: number, problem: string): never {
  return fail(fieldMessage(index, problem));
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A YAML null reads as absent. */
function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

function isFieldType(value: unknown): value is IntakeFieldType {
  return typeof value === "string" && (FIELD_TYPES as readonly string[]).includes(value);
}

/** Own properties only, so an id such as "constructor" cannot read a prototype member. */
function own(record: Mapping, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function readYaml(text: string): unknown {
  try {
    // logLevel "silent" would make parse discard syntax errors and return a partial value, so "error" is used: it throws
    // on errors and prints no warnings.
    return parse(text, { logLevel: "error" });
  } catch {
    // The parser's message quotes the YAML it failed on, so it is not passed on.
    return fail(MSG.yaml);
  }
}

/** The trimmed text, when it is a string of min to max characters. */
function trimmedText(value: unknown, min: number, max: number, message: string): string {
  if (typeof value !== "string") fail(message);
  const text = value.trim();
  if (text.length < min || text.length > max) fail(message);
  return text;
}

/** An optional string, or "" when absent. Kept as written. */
function optionalText(value: unknown, message: string): string {
  if (absent(value)) return "";
  if (typeof value !== "string") fail(message);
  return value;
}

/** A string or a list of strings; absent is the empty list. */
function listOfStrings(value: unknown, message: string): unknown[] {
  if (absent(value)) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value;
  return fail(message);
}

function mappingOf(value: unknown, index: number, problem: string): Mapping {
  if (absent(value)) return {};
  if (!isMapping(value)) fieldError(index, problem);
  return value;
}

function booleanOf(value: unknown, index: number, problem: string): boolean {
  if (absent(value)) return false;
  if (typeof value !== "boolean") fieldError(index, problem);
  return value;
}

function optionList(value: unknown, index: number): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.options) fieldError(index, "needs 1 to 100 options");
  return value;
}

function dropdownOptions(value: unknown, index: number): IntakeOption[] {
  return optionList(value, index).map((option) => ({
    label: trimmedText(option, 1, LIMITS.optionLabel, fieldMessage(index, "has an invalid option")),
    required: false,
  }));
}

function checkboxOptions(value: unknown, index: number): IntakeOption[] {
  return optionList(value, index).map((option) => {
    if (!isMapping(option)) fieldError(index, "has an invalid option");
    return {
      label: trimmedText(option.label, 1, LIMITS.optionLabel, fieldMessage(index, "has an invalid option")),
      required: booleanOf(option.required, index, "has an invalid required flag"),
    };
  });
}

function templateTitlePrefix(value: unknown): string {
  const text = optionalText(value, MSG.title);
  if (text.length > LIMITS.titlePrefix) fail(MSG.title);
  if (CONTROL.test(text)) fail(MSG.titleLine);
  return text;
}

function templateLabels(value: unknown): string[] {
  const items = listOfStrings(value, MSG.labels);
  if (items.length > LIMITS.templateLabels) fail(MSG.labels);
  return items.map((item) => trimmedText(item, 1, LIMITS.templateLabel, MSG.labels));
}

function templateProjects(value: unknown): string[] {
  const items = listOfStrings(value, MSG.projects);
  if (items.length > LIMITS.templateProjects) fail(MSG.projectCount);
  return items.map((item) => {
    const ref = typeof item === "string" ? item.trim() : "";
    if (!PROJECT_PATTERN.test(ref)) fail(MSG.projects);
    return ref;
  });
}

/**
 * "title" is the error key of the title input, so no field may use it. The other ids are keys of Object.prototype: an
 * answers object must not shadow them ("__proto__" would silently drop its answer).
 */
function isReservedId(id: string): boolean {
  return id === "title" || id in Object.prototype;
}

/** Lower-case letters and digits, with each run of anything else as one "-", at most 64 characters. */
function slugOf(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, ID_MAX)
    .replace(/-+$/, "");
}

/** `base`, or `base` with the smallest counter suffix that no other id uses. The result stays within 64 characters. */
function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  for (let counter = 2; used.has(id) || isReservedId(id); counter++) {
    const suffix = `-${counter}`;
    id = `${base.slice(0, ID_MAX - suffix.length)}${suffix}`;
  }
  used.add(id);
  return id;
}

interface FieldDraft {
  /** The YAML id, when the template gives one. */
  explicitId: string | undefined;
  type: IntakeFieldType;
  label: string;
  description: string;
  placeholder: string;
  value: string;
  required: boolean;
  options: IntakeOption[];
  multiple: boolean;
}

/** One body item, read and validated. Unknown keys are ignored. */
function readField(item: unknown, index: number): FieldDraft {
  if (!isMapping(item)) fieldError(index, "is not a mapping");
  const type = item.type;
  if (!isFieldType(type)) fieldError(index, "has an unsupported type");

  const rawId = item.id;
  let explicitId: string | undefined;
  if (!absent(rawId)) {
    if (typeof rawId !== "string" || !ID_PATTERN.test(rawId)) fieldError(index, "has an invalid id");
    if (isReservedId(rawId)) fieldError(index, "has a reserved id");
    explicitId = rawId;
  }

  const attributes = mappingOf(item.attributes, index, "has invalid attributes");
  const validations = mappingOf(item.validations, index, "has invalid validations");
  const required = booleanOf(validations.required, index, "has an invalid required flag");

  if (type === "markdown") {
    return {
      explicitId,
      type,
      label: "",
      description: "",
      placeholder: "",
      value: optionalText(attributes.value, fieldMessage(index, "has an invalid value")),
      required: false,
      options: [],
      multiple: false,
    };
  }

  const label = trimmedText(attributes.label, 1, LIMITS.fieldLabel, fieldMessage(index, "needs a label of 1 to 200 characters"));
  const description = optionalText(attributes.description, fieldMessage(index, "has an invalid description")).trim();
  const base = { explicitId, type, label, description, required };

  if (type === "dropdown") {
    return {
      ...base,
      placeholder: "",
      value: "",
      options: dropdownOptions(attributes.options, index),
      multiple: booleanOf(attributes.multiple, index, "has an invalid multiple flag"),
    };
  }
  if (type === "checkboxes") {
    return { ...base, placeholder: "", value: "", options: checkboxOptions(attributes.options, index), multiple: false };
  }
  // The default text is what the client starts from, so it must fit the field the client will answer.
  const value = optionalText(attributes.value, fieldMessage(index, "has an invalid value"));
  const max = type === "textarea" ? LIMITS.textarea : LIMITS.input;
  if (value.trim().length > max) fieldError(index, "has a default value that is too long");
  return {
    ...base,
    placeholder: optionalText(attributes.placeholder, fieldMessage(index, "has an invalid placeholder")),
    value,
    options: [],
    multiple: false,
  };
}

/**
 * Parses one template file. Throws InvalidInputError with a fixed message; the message never repeats the YAML.
 * Only the keys this module reads are validated. Assignees are ignored.
 */
export function parseIntakeTemplate(slug: string, yamlText: string): IntakeTemplate {
  const doc = readYaml(yamlText);
  if (!isMapping(doc)) fail(MSG.mapping);

  const name = trimmedText(doc.name, 1, LIMITS.name, MSG.name);
  const description = trimmedText(doc.description, 1, LIMITS.description, MSG.description);
  const titlePrefix = templateTitlePrefix(doc.title);
  const labels = templateLabels(doc.labels);
  const projects = templateProjects(doc.projects);

  const body = doc.body;
  if (!Array.isArray(body) || body.length < 1 || body.length > LIMITS.fields) fail(MSG.body);
  const drafts = body.map((item, index) => readField(item, index));

  // Explicit ids are reserved first, so a generated id never takes one.
  const used = new Set<string>();
  drafts.forEach((draft, index) => {
    if (draft.explicitId === undefined) return;
    if (used.has(draft.explicitId)) fieldError(index, "has a duplicate id");
    used.add(draft.explicitId);
  });

  const fields = drafts.map(
    (draft, index): IntakeField => ({
      id: draft.explicitId ?? uniqueId(slugOf(draft.label) || `field-${index}`, used),
      type: draft.type,
      label: draft.label,
      description: draft.description,
      placeholder: draft.placeholder,
      value: draft.value,
      required: draft.required,
      options: draft.options,
      multiple: draft.multiple,
    }),
  );

  return { slug, name, description, titlePrefix, labels, projects, fields };
}

/** An answer, trimmed and checked, or the message that says why it is not usable. */
type Answer = { value: string | string[] } | { error: string };

function textAnswer(field: IntakeField, raw: unknown): Answer {
  if (!absent(raw) && typeof raw !== "string") return { error: ANSWER.text };
  const value = typeof raw === "string" ? raw.trim() : "";
  const max = field.type === "textarea" ? LIMITS.textarea : LIMITS.input;
  if (value.length > max) return { error: `Use at most ${max} characters.` };
  if (field.required && value === "") return { error: ANSWER.required };
  return { value };
}

function singleAnswer(field: IntakeField, raw: unknown): Answer {
  if (!absent(raw) && typeof raw !== "string") return { error: ANSWER.notListed };
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") return field.required ? { error: ANSWER.required } : { value };
  return field.options.some((option) => option.label === value) ? { value } : { error: ANSWER.notListed };
}

/** The labels as a list of trimmed strings, or undefined when the value is not a list of strings. */
function stringList(raw: unknown): string[] | undefined {
  if (absent(raw)) return [];
  if (!Array.isArray(raw)) return undefined;
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return undefined;
    list.push(item.trim());
  }
  return list;
}

/** Checkboxes, and dropdowns that allow several options. Duplicates are dropped, and the sent order is kept. */
function listAnswer(field: IntakeField, raw: unknown): Answer {
  const list = stringList(raw);
  if (!list) return { error: ANSWER.notListed };
  const chosen = [...new Set(list)];
  const labels = field.options.map((option) => option.label);
  if (chosen.some((label) => !labels.includes(label))) return { error: ANSWER.notListed };
  if (field.options.some((option) => option.required && !chosen.includes(option.label))) return { error: ANSWER.requiredOption };
  if (field.required && chosen.length === 0) return { error: ANSWER.required };
  return { value: chosen };
}

function answerFor(field: IntakeField, raw: unknown): Answer {
  if (field.type === "checkboxes" || (field.type === "dropdown" && field.multiple)) return listAnswer(field, raw);
  if (field.type === "dropdown") return singleAnswer(field, raw);
  return textAnswer(field, raw);
}

/** The labels a client sent, trimmed and de-duplicated in the order sent. Anything that is not a string is dropped. */
function labelsSent(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const labels = raw.filter((item): item is string => typeof item === "string").map((item) => item.trim());
  return [...new Set(labels)];
}

/**
 * One field's section of the body: a "### label" heading, a blank line, then the value. This shows what was sent, trimmed,
 * and does not apply the checks (checkIntake does that), so an answer that fails a check still renders what it chose.
 */
function sectionFor(field: IntakeField, raw: unknown): { id: string; text: string } {
  const heading = `### ${field.label}`;
  if (field.type === "checkboxes") {
    const chosen = new Set(labelsSent(raw));
    const lines = field.options.map((option) => `- [${chosen.has(option.label) ? "x" : " "}] ${option.label}`);
    return { id: field.id, text: `${heading}\n\n${lines.join("\n")}` };
  }
  const text =
    field.type === "dropdown" && field.multiple
      ? labelsSent(raw).join(", ")
      : typeof raw === "string"
        ? raw.trim()
        : "";
  return { id: field.id, text: `${heading}\n\n${text === "" ? NO_RESPONSE : text}` };
}

/** Markdown fields are not part of the body. Fields appear in template order. */
function renderSections(template: IntakeTemplate, answers: Mapping): { id: string; text: string }[] {
  return template.fields.filter((field) => field.type !== "markdown").map((field) => sectionFor(field, own(answers, field.id)));
}

/**
 * Checks a client's title and answers against the template. On success the title is the template's titlePrefix followed
 * by the trimmed title, and the body is the issue body. Errors are keyed by field id, plus "title".
 * Text limits and required checks apply to the trimmed value. Labels and projects are not checked here.
 */
export function checkIntake(template: IntakeTemplate, input: { title: unknown; answers: unknown }): IntakeCheck {
  const errors = new Map<string, string>();
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title === "") errors.set("title", ANSWER.titleRequired);
  else if (CONTROL.test(title)) errors.set("title", ANSWER.titleOneLine);
  else if (title.length > LIMITS.title) errors.set("title", ANSWER.titleLong);
  else if (template.titlePrefix.length + title.length > ISSUE_TITLE_MAX) {
    // The issue's title is the prefix and the client's title together, and GitHub refuses more than ISSUE_TITLE_MAX.
    errors.set("title", `Use at most ${ISSUE_TITLE_MAX - template.titlePrefix.length} characters for the title.`);
  }

  const given: Mapping = isMapping(input.answers) ? input.answers : {};
  const accepted: [string, string | string[]][] = [];
  for (const field of template.fields) {
    if (field.type === "markdown") continue;
    const answer = answerFor(field, own(given, field.id));
    if ("error" in answer) errors.set(field.id, answer.error);
    else accepted.push([field.id, answer.value]);
  }
  if (errors.size > 0) return { ok: false, errors: Object.fromEntries(errors) };

  const sections = renderSections(template, Object.fromEntries(accepted));
  // The body limit is reported on the first field whose section takes the body past it.
  let length = 0;
  for (const [index, section] of sections.entries()) {
    length += (index > 0 ? 2 : 0) + section.text.length;
    if (length > LIMITS.body) return { ok: false, errors: { [section.id]: ANSWER.bodyLong } };
  }
  return {
    ok: true,
    title: `${template.titlePrefix}${title}`,
    body: sections.map((section) => section.text).join("\n\n"),
  };
}

/** The issue body GitHub would build for these answers: one "### label" section per non-markdown field, in order. */
export function renderIntakeBody(template: IntakeTemplate, answers: IntakeAnswers): string {
  return renderSections(template, answers)
    .map((section) => section.text)
    .join("\n\n");
}
