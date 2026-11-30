import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { IntakeCheckError, type IntakeField, type IntakeTemplateView } from "../../api/intake";
import {
  clientErrors,
  errorTexts,
  initialAnswers,
  issueHref,
  newRequestId,
  serverFieldErrors,
  skippedNotes,
  toSubmitBody,
  type IntakeFormState,
} from "./IntakeTab";

function opt(label: string, required = false) {
  return { label, required };
}

function field(id: string, type: IntakeField["type"], over: Partial<IntakeField> = {}): IntakeField {
  return { id, type, label: id, description: "", placeholder: "", value: "", required: false, options: [], multiple: false, ...over };
}

const TEMPLATE: IntakeTemplateView = {
  slug: "bug",
  name: "Bug report",
  description: "Something is broken.",
  titlePrefix: "[Bug] ",
  fields: [
    field("intro", "markdown", { label: "", value: "Tell us what happened." }),
    field("summary", "input", { label: "Summary", required: true }),
    field("details", "textarea", { label: "Details", value: "Steps:" }),
    field("area", "dropdown", { label: "Area", required: true, options: [opt("Web"), opt("API")] }),
    field("tags", "dropdown", { label: "Tags", multiple: true, options: [opt("a"), opt("b")] }),
    field("checks", "checkboxes", { label: "Checks", options: [opt("I searched", true), opt("Logs attached")] }),
  ],
};

function filled(over: Partial<IntakeFormState> = {}): IntakeFormState {
  return {
    title: "Crash on save",
    answers: { summary: "Save fails", details: "Steps:", area: "Web", tags: [], checks: ["I searched"] },
    ...over,
  };
}

function withAnswer(id: string, value: string | string[]): IntakeFormState {
  return filled({ answers: { ...filled().answers, [id]: value } });
}

describe("initialAnswers", () => {
  it("starts each answer from its default text or from nothing chosen, and leaves markdown out", () => {
    expect(initialAnswers(TEMPLATE)).toEqual({ summary: "", details: "Steps:", area: "", tags: [], checks: [] });
  });
});

describe("clientErrors", () => {
  it("has no errors for a complete form", () => {
    expect(clientErrors(TEMPLATE, filled())).toEqual({});
  });

  it("requires a title after trimming, and allows at most 200 characters", () => {
    expect(clientErrors(TEMPLATE, filled({ title: "   " })).title).toBe("Enter a title.");
    expect(clientErrors(TEMPLATE, filled({ title: "x".repeat(200) })).title).toBeUndefined();
    expect(clientErrors(TEMPLATE, filled({ title: ` ${"x".repeat(200)} ` })).title).toBeUndefined();
    expect(clientErrors(TEMPLATE, filled({ title: "x".repeat(201) })).title).toBe("Use at most 200 characters for the title.");
  });

  it("requires a required input, and allows at most 500 characters", () => {
    expect(clientErrors(TEMPLATE, withAnswer("summary", "  ")).summary).toBe("This field is required.");
    expect(clientErrors(TEMPLATE, withAnswer("summary", "x".repeat(500))).summary).toBeUndefined();
    expect(clientErrors(TEMPLATE, withAnswer("summary", "x".repeat(501))).summary).toBe("Use at most 500 characters.");
    // The server trims text before it counts, so surrounding spaces do not count.
    expect(clientErrors(TEMPLATE, withAnswer("summary", ` ${"x".repeat(500)} `)).summary).toBeUndefined();
  });

  it("allows at most 20000 characters in a textarea, and leaves an empty optional one alone", () => {
    expect(clientErrors(TEMPLATE, withAnswer("details", "x".repeat(20000))).details).toBeUndefined();
    expect(clientErrors(TEMPLATE, withAnswer("details", "x".repeat(20001))).details).toBe("Use at most 20000 characters.");
    expect(clientErrors(TEMPLATE, withAnswer("details", "")).details).toBeUndefined();
  });

  it("requires a required dropdown, and accepts only a listed option", () => {
    expect(clientErrors(TEMPLATE, withAnswer("area", "")).area).toBe("This field is required.");
    expect(clientErrors(TEMPLATE, withAnswer("area", "Mobile")).area).toBe("Choose only options from the list.");
  });

  it("accepts only listed labels in a multiple dropdown, and allows it to stay empty when optional", () => {
    expect(clientErrors(TEMPLATE, withAnswer("tags", ["a", "z"])).tags).toBe("Choose only options from the list.");
    expect(clientErrors(TEMPLATE, withAnswer("tags", [])).tags).toBeUndefined();
    expect(clientErrors(TEMPLATE, withAnswer("tags", ["a", "b"])).tags).toBeUndefined();
  });

  it("requires every checkbox option marked required, and accepts only listed labels", () => {
    expect(clientErrors(TEMPLATE, withAnswer("checks", ["Logs attached"])).checks).toBe("Check every option marked as required.");
    expect(clientErrors(TEMPLATE, withAnswer("checks", ["I searched", "Other"])).checks).toBe("Choose only options from the list.");
    expect(clientErrors(TEMPLATE, withAnswer("checks", ["I searched", "Logs attached"])).checks).toBeUndefined();
  });

  it("requires at least one box on a checkbox field that is marked required", () => {
    const template: IntakeTemplateView = {
      ...TEMPLATE,
      fields: [field("ack", "checkboxes", { label: "Ack", required: true, options: [opt("Yes")] })],
    };
    expect(clientErrors(template, { title: "t", answers: { ack: [] } }).ack).toBe("This field is required.");
  });

  it("keeps the prefix and the title within GitHub's 256 characters, as the server does", () => {
    const title = "x".repeat(200);
    expect(clientErrors({ ...TEMPLATE, titlePrefix: "P".repeat(56) }, filled({ title })).title).toBeUndefined();
    expect(clientErrors({ ...TEMPLATE, titlePrefix: "P".repeat(57) }, filled({ title })).title).toBe("Use at most 199 characters for the title.");
  });

  it("never reports a markdown field", () => {
    expect(clientErrors(TEMPLATE, filled())).not.toHaveProperty("intro");
  });
});

describe("toSubmitBody", () => {
  it("trims the title, sends answers in their I0 shapes in option order, and omits empty optional fields", () => {
    const state = filled({
      title: "  Crash on save  ",
      answers: { summary: "  Save fails  ", details: "   ", area: "Web", tags: [], checks: ["Logs attached", "I searched"] },
    });
    expect(toSubmitBody(TEMPLATE, state)).toEqual({
      title: "Crash on save",
      answers: { summary: "Save fails", area: "Web", checks: ["I searched", "Logs attached"] },
    });
  });

  it("keeps a required field even when it is empty, so the server gives the final answer", () => {
    expect(toSubmitBody(TEMPLATE, withAnswer("area", "")).answers.area).toBe("");
  });

  it("sends a multiple dropdown as an array in option order, and a single dropdown as a string", () => {
    const body = toSubmitBody(TEMPLATE, withAnswer("tags", ["b", "a"]));
    expect(body.answers.tags).toEqual(["a", "b"]);
    expect(body.answers.area).toBe("Web");
  });

  it("never includes a markdown field", () => {
    expect(toSubmitBody(TEMPLATE, filled()).answers).not.toHaveProperty("intro");
  });
});

describe("errorTexts", () => {
  it("lists the title first, then the fields in template order, then any other key, without repeating one", () => {
    expect(errorTexts(TEMPLATE, { details: "Too long.", other: "Unknown.", title: "Title problem.", summary: "Required." })).toEqual([
      "Title problem.",
      "Required.",
      "Too long.",
      "Unknown.",
    ]);
  });
});

describe("serverFieldErrors", () => {
  it("returns the field errors of a 400 from the intake route", () => {
    expect(serverFieldErrors(new IntakeCheckError("Check the highlighted fields.", { summary: "Too vague." }))).toEqual({
      summary: "Too vague.",
    });
  });

  it("returns null for a 400 with no field errors, for a 422, and for any other failure", () => {
    expect(serverFieldErrors(new IntakeCheckError("Check the highlighted fields.", {}))).toBeNull();
    expect(serverFieldErrors(new ApiError(422, "public", { gate: "visibility" }))).toBeNull();
    expect(serverFieldErrors(new Error("offline"))).toBeNull();
  });
});

describe("issueHref", () => {
  it("keeps an https address and refuses any other", () => {
    expect(issueHref("https://github.com/acme/app/issues/42")).toBe("https://github.com/acme/app/issues/42");
    expect(issueHref("http://github.com/acme/app/issues/42")).toBeNull();
    expect(issueHref("javascript:alert(1)")).toBeNull();
    expect(issueHref("not a url")).toBeNull();
  });
});

describe("skippedNotes", () => {
  it("is empty when every label and project was applied", () => {
    expect(skippedNotes({ labels: [], projects: [] })).toEqual([]);
  });

  it("names the labels and the projects that were not applied, in plain words", () => {
    expect(skippedNotes({ labels: ["triage", "bug"], projects: ["acme/3"] })).toEqual([
      "These labels do not exist in this repository, so they were not added: triage, bug.",
      "These projects could not be found, so the request was not added to them: acme/3.",
    ]);
  });
});

describe("newRequestId", () => {
  const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is a UUID where the browser provides one", () => {
    const id = newRequestId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(newRequestId()).not.toBe(id);
  });

  it("falls back to a time-based id that the server accepts when randomUUID is not available", () => {
    vi.stubGlobal("crypto", {});
    const first = newRequestId();
    const second = newRequestId();
    expect(first).toMatch(REQUEST_ID);
    expect(second).toMatch(REQUEST_ID);
    expect(second).not.toBe(first);
  });
});
