// Intake forms (the Requests tab). The types mirror packages/core/src/intake.ts; this app does not import core.
// Every call acts as the signed-in person: the server creates the issue with the client's own token (ADR 0003).
import { ApiError, path, request } from "./client";

export type IntakeFieldType = "markdown" | "textarea" | "input" | "dropdown" | "checkboxes";

export interface IntakeOption {
  label: string;
  /** checkboxes only; false for dropdown options. */
  required: boolean;
}

export interface IntakeField {
  id: string;
  type: IntakeFieldType;
  /** "" for markdown. */
  label: string;
  /** "" when none. */
  description: string;
  /** "" when none. */
  placeholder: string;
  /** The default text (input, textarea), or the markdown text (markdown). "" otherwise. */
  value: string;
  /** Always false for markdown. */
  required: boolean;
  /** dropdown and checkboxes; [] otherwise. */
  options: IntakeOption[];
  /** dropdown only: true lets several options be chosen. */
  multiple: boolean;
}

export interface IntakeTemplateView {
  slug: string;
  name: string;
  description: string;
  titlePrefix: string;
  fields: IntakeField[];
}

/** What the client answered, keyed by field id. input, textarea and a single dropdown are strings; the others are label arrays. */
export type IntakeAnswers = Record<string, string | string[]>;

export interface IntakeList {
  templates: IntakeTemplateView[];
  skipped: { slug: string; reason: string }[];
}

export interface IntakeCreated {
  number: number;
  url: string;
  skipped: { labels: string[]; projects: string[] };
  /** True when an earlier send of this request had already made the issue, so nothing new was created. */
  recovered?: boolean;
}

export interface IntakeSubmission {
  title: string;
  answers: IntakeAnswers;
  visibilityConfirm?: "PUBLIC";
  /** The client's id for this request, kept until its outcome is known. The server creates at most one issue per id. */
  requestId?: string;
}

/** A 400 from the intake route. `errors` maps each failing field id (and "title") to its message. */
export class IntakeCheckError extends ApiError {
  constructor(
    message: string,
    public errors: Record<string, string>,
  ) {
    super(400, message, { error: message });
  }
}

export function listIntake(owner: string, repo: string): Promise<IntakeList> {
  return request("GET", path("/api/repos/:owner/:repo/intake", { owner, repo }));
}

/**
 * Creates the issue as the signed-in person. A 400 carries the per-field `errors` the form needs, so it becomes an
 * IntakeCheckError. Every other failure is request()'s ApiError, and a 401 announces the sign-in banner there.
 */
export async function submitIntake(owner: string, repo: string, slug: string, body: IntakeSubmission): Promise<IntakeCreated> {
  try {
    return await request<IntakeCreated>("POST", path("/api/repos/:owner/:repo/intake/:slug", { owner, repo, slug }), body);
  } catch (err) {
    if (err instanceof ApiError && err.status === 400 && err.body.errors) throw new IntakeCheckError(err.message, err.body.errors);
    throw err;
  }
}
