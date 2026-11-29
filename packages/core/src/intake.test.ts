import { describe, expect, it } from "vitest";
import { checkIntake, parseIntakeTemplate, renderIntakeBody, type IntakeTemplate } from "./intake";
import { InvalidInputError } from "./types";

/** The error a call throws. Fails the test when the call returns. */
function thrownBy(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to throw");
}

const COMPLETE = `
name: Bug report
description: Something is broken
title: "[Bug]: "
labels: [bug, triage]
projects:
  - Potomac-Solutions/3
assignees: [mnich]
body:
  - type: markdown
    attributes:
      value: Thanks for taking the time.
  - type: input
    id: app-version
    attributes:
      label: App version
      description: Shown in the footer
      placeholder: "1.2.0"
      value: "1.2.0"
    validations:
      required: true
  - type: textarea
    attributes:
      label: Steps to reproduce
      placeholder: Tell us what you did
    validations:
      required: false
  - type: dropdown
    attributes:
      label: Area
      options:
        - Board
        - Planning
    validations:
      required: true
  - type: dropdown
    attributes:
      label: Browsers
      multiple: true
      options: [Chrome, Firefox, Safari]
  - type: checkboxes
    attributes:
      label: Checks
      options:
        - label: I searched first
          required: true
        - label: I can reproduce it
`;

/** A template with one field of each kind that checkIntake checks. */
const CHECK = parseIntakeTemplate(
  "bug",
  `
name: Bug
description: Broken
title: "[Bug]: "
body:
  - type: markdown
    attributes:
      value: Not part of the body.
  - type: input
    id: title-field
    attributes:
      label: Short summary
    validations:
      required: true
  - type: textarea
    id: details
    attributes:
      label: Details
  - type: dropdown
    id: area
    attributes:
      label: Area
      options: [Board, Planning]
    validations:
      required: true
  - type: dropdown
    id: browsers
    attributes:
      label: Browsers
      multiple: true
      options: [Chrome, Firefox, Safari]
  - type: checkboxes
    id: checks
    attributes:
      label: Checks
      options:
        - label: I searched first
          required: true
        - label: I can reproduce it
`,
);

/** A one-field template body, for tests that vary only the field. */
function withBody(body: string): string {
  return `name: Test\ndescription: Test\nbody:\n${body}`;
}

describe("parseIntakeTemplate", () => {
  it("parses a complete template, in body order, with every field kind", () => {
    const template = parseIntakeTemplate("bug-report", COMPLETE);
    expect(template).toEqual({
      slug: "bug-report",
      name: "Bug report",
      description: "Something is broken",
      titlePrefix: "[Bug]: ",
      labels: ["bug", "triage"],
      projects: ["Potomac-Solutions/3"],
      fields: [
        {
          id: "field-0",
          type: "markdown",
          label: "",
          description: "",
          placeholder: "",
          value: "Thanks for taking the time.",
          required: false,
          options: [],
          multiple: false,
        },
        {
          id: "app-version",
          type: "input",
          label: "App version",
          description: "Shown in the footer",
          placeholder: "1.2.0",
          value: "1.2.0",
          required: true,
          options: [],
          multiple: false,
        },
        {
          id: "steps-to-reproduce",
          type: "textarea",
          label: "Steps to reproduce",
          description: "",
          placeholder: "Tell us what you did",
          value: "",
          required: false,
          options: [],
          multiple: false,
        },
        {
          id: "area",
          type: "dropdown",
          label: "Area",
          description: "",
          placeholder: "",
          value: "",
          required: true,
          options: [
            { label: "Board", required: false },
            { label: "Planning", required: false },
          ],
          multiple: false,
        },
        {
          id: "browsers",
          type: "dropdown",
          label: "Browsers",
          description: "",
          placeholder: "",
          value: "",
          required: false,
          options: [
            { label: "Chrome", required: false },
            { label: "Firefox", required: false },
            { label: "Safari", required: false },
          ],
          multiple: true,
        },
        {
          id: "checks",
          type: "checkboxes",
          label: "Checks",
          description: "",
          placeholder: "",
          value: "",
          required: false,
          options: [
            { label: "I searched first", required: true },
            { label: "I can reproduce it", required: false },
          ],
          multiple: false,
        },
      ],
    });
  });

  it("parses a minimal template with defaults", () => {
    const template = parseIntakeTemplate(
      "question",
      withBody("  - type: textarea\n    attributes:\n      label: Question\n"),
    );
    expect(template.titlePrefix).toBe("");
    expect(template.labels).toEqual([]);
    expect(template.projects).toEqual([]);
    expect(template.fields).toEqual([
      {
        id: "question",
        type: "textarea",
        label: "Question",
        description: "",
        placeholder: "",
        value: "",
        required: false,
        options: [],
        multiple: false,
      },
    ]);
  });

  it("accepts a single label and a single project written as strings", () => {
    const template = parseIntakeTemplate(
      "t",
      `name: T\ndescription: T\nlabels: bug\nprojects: "Potomac-Solutions/3"\nbody:\n  - type: markdown\n`,
    );
    expect(template.labels).toEqual(["bug"]);
    expect(template.projects).toEqual(["Potomac-Solutions/3"]);
  });

  it("forces required to false on markdown", () => {
    const template = parseIntakeTemplate(
      "t",
      withBody("  - type: markdown\n    validations:\n      required: true\n    attributes:\n      value: Hi\n"),
    );
    expect(template.fields[0]?.required).toBe(false);
  });

  it("fails with a fixed message for each shape problem", () => {
    const cases: [string, string, string][] = [
      ["unreadable YAML", "name: [unclosed\n", "Template YAML could not be read"],
      ["a top level that is not a mapping", "- a\n- b\n", "Template must be a mapping"],
      ["a missing name", withBody("  - type: markdown\n").replace("name: Test\n", ""), "Template name must be 1 to 100 characters"],
      ["a name of 101 characters", `name: ${"n".repeat(101)}\ndescription: D\nbody:\n  - type: markdown\n`, "Template name must be 1 to 100 characters"],
      ["a blank description", "name: N\ndescription: '   '\nbody:\n  - type: markdown\n", "Template description must be 1 to 500 characters"],
      ["a title of 201 characters", `name: N\ndescription: D\ntitle: "${"t".repeat(201)}"\nbody:\n  - type: markdown\n`, "Template title must be a string of at most 200 characters"],
      ["eleven labels", `name: N\ndescription: D\nlabels: [a, b, c, d, e, f, g, h, i, j, k]\nbody:\n  - type: markdown\n`, "Template labels must be up to 10 names of 1 to 50 characters"],
      ["a label of 51 characters", `name: N\ndescription: D\nlabels: ["${"l".repeat(51)}"]\nbody:\n  - type: markdown\n`, "Template labels must be up to 10 names of 1 to 50 characters"],
      ["a project without a number", "name: N\ndescription: D\nprojects: [Potomac-Solutions]\nbody:\n  - type: markdown\n", "Template projects must be owner/number references"],
      ["eleven projects", `name: N\ndescription: D\nprojects: [${Array.from({ length: 11 }, (_, i) => `acme/${i + 1}`).join(", ")}]\nbody:\n  - type: markdown\n`, "Template projects must be up to 10 owner/number references"],
      ["a description of 501 characters", `name: N\ndescription: "${"d".repeat(501)}"\nbody:\n  - type: markdown\n`, "Template description must be 1 to 500 characters"],
      ["an empty body", "name: N\ndescription: D\nbody: []\n", "Template body must be a list of 1 to 30 fields"],
      ["thirty-one body items", `name: N\ndescription: D\nbody:\n${"  - type: markdown\n".repeat(31)}`, "Template body must be a list of 1 to 30 fields"],
      ["an unsupported type on field 3", withBody("  - type: markdown\n  - type: input\n    id: a\n    attributes:\n      label: A\n  - type: select\n    attributes:\n      label: B\n"), "Template field 3 has an unsupported type"],
      ["an input without a label", withBody("  - type: input\n    attributes: {}\n"), "Template field 1 needs a label of 1 to 200 characters"],
      ["an id with a space", withBody("  - type: input\n    id: 'bad id'\n    attributes:\n      label: A\n"), "Template field 1 has an invalid id"],
      ["a duplicate id", withBody("  - type: input\n    id: same\n    attributes:\n      label: A\n  - type: input\n    id: same\n    attributes:\n      label: B\n"), "Template field 2 has a duplicate id"],
      ["a dropdown with no options", withBody("  - type: dropdown\n    attributes:\n      label: A\n      options: []\n"), "Template field 1 needs 1 to 100 options"],
      ["a dropdown with 101 options", withBody(`  - type: dropdown\n    attributes:\n      label: A\n      options: [${Array.from({ length: 101 }, (_, i) => `o${i}`).join(", ")}]\n`), "Template field 1 needs 1 to 100 options"],
      ["a checkbox option that is not a mapping", withBody("  - type: checkboxes\n    attributes:\n      label: A\n      options: [Plain]\n"), "Template field 1 has an invalid option"],
      ["a required flag that is text", withBody("  - type: input\n    attributes:\n      label: A\n    validations:\n      required: \"yes\"\n"), "Template field 1 has an invalid required flag"],
      ["a multiple flag that is text", withBody("  - type: dropdown\n    attributes:\n      label: A\n      multiple: \"true\"\n      options: [X]\n"), "Template field 1 has an invalid multiple flag"],
      ["a default value that is a number", withBody("  - type: input\n    attributes:\n      label: A\n      value: 3\n"), "Template field 1 has an invalid value"],
    ];
    for (const [what, yaml, message] of cases) {
      const error = thrownBy(() => parseIntakeTemplate("t", yaml));
      expect(error, what).toBeInstanceOf(InvalidInputError);
      expect(error.message, what).toBe(message);
    }
  });

  it("refuses a reserved id, a default value over its field's limit, and a title prefix on more than one line", () => {
    const cases: [string, string, string][] = [
      ["the id title", withBody("  - type: input\n    id: title\n    attributes:\n      label: A\n"), "Template field 1 has a reserved id"],
      ["the id __proto__", withBody("  - type: input\n    id: __proto__\n    attributes:\n      label: A\n"), "Template field 1 has a reserved id"],
      ["the id constructor", withBody("  - type: input\n    id: constructor\n    attributes:\n      label: A\n"), "Template field 1 has a reserved id"],
      ["an input default of 501 characters", withBody(`  - type: input\n    attributes:\n      label: A\n      value: "${"v".repeat(501)}"\n`), "Template field 1 has a default value that is too long"],
      ["a textarea default of 20001 characters", withBody(`  - type: textarea\n    attributes:\n      label: A\n      value: "${"v".repeat(20001)}"\n`), "Template field 1 has a default value that is too long"],
      ["a title prefix on two lines", "name: N\ndescription: D\ntitle: |\n  [Bug]\n  more\nbody:\n  - type: markdown\n", "Template title must be one line of text"],
    ];
    for (const [what, yaml, message] of cases) {
      const error = thrownBy(() => parseIntakeTemplate("t", yaml));
      expect(error, what).toBeInstanceOf(InvalidInputError);
      expect(error.message, what).toBe(message);
    }
  });

  it("accepts a default value that exactly fits its field", () => {
    const template = parseIntakeTemplate("t", withBody(`  - type: input\n    attributes:\n      label: A\n      value: "${"v".repeat(500)}"\n`));
    expect(template.fields[0]?.value).toHaveLength(500);
  });

  it("never repeats the YAML in an error message", () => {
    const unreadable = thrownBy(() => parseIntakeTemplate("t", "name: [secret-token-value"));
    expect(unreadable.message).not.toContain("secret-token-value");
    const unsupported = thrownBy(() => parseIntakeTemplate("t", withBody("  - type: secret-field-text\n")));
    expect(unsupported.message).not.toContain("secret-field-text");
  });
});

describe("intake field ids", () => {
  it("slugs a label without an id: lower case, runs of other characters as one dash, trimmed", () => {
    const template = parseIntakeTemplate("t", withBody("  - type: input\n    attributes:\n      label: '  Steps & results (v2)!  '\n"));
    expect(template.fields[0]?.id).toBe("steps-results-v2");
  });

  it("uses field-<index> when the label has no letters or digits, counting body items from zero", () => {
    const template = parseIntakeTemplate(
      "t",
      withBody("  - type: markdown\n  - type: input\n    attributes:\n      label: '???'\n"),
    );
    expect(template.fields.map((field) => field.id)).toEqual(["field-0", "field-1"]);
  });

  it("keeps explicit ids and gives a generated id that would collide a counter suffix", () => {
    const template = parseIntakeTemplate(
      "t",
      withBody("  - type: input\n    attributes:\n      label: Email\n  - type: input\n    id: email\n    attributes:\n      label: Work email\n"),
    );
    expect(template.fields.map((field) => field.id)).toEqual(["email-2", "email"]);
  });

  it("suffixes repeated generated ids with a counter", () => {
    const template = parseIntakeTemplate(
      "t",
      withBody("  - type: input\n    attributes:\n      label: Name\n  - type: input\n    attributes:\n      label: Name\n  - type: input\n    attributes:\n      label: Name\n"),
    );
    expect(template.fields.map((field) => field.id)).toEqual(["name", "name-2", "name-3"]);
  });

  it("gives a generated id a counter suffix when it would be the title key or an Object.prototype key", () => {
    const template = parseIntakeTemplate(
      "t",
      withBody("  - type: input\n    attributes:\n      label: Title\n  - type: input\n    attributes:\n      label: Constructor\n"),
    );
    expect(template.fields.map((field) => field.id)).toEqual(["title-2", "constructor-2"]);
  });

  it("keeps generated ids within 64 characters, and unique after the counter is added", () => {
    const long = "a".repeat(80);
    const template = parseIntakeTemplate(
      "t",
      withBody(`  - type: input\n    attributes:\n      label: ${long}\n  - type: input\n    attributes:\n      label: ${long}\n`),
    );
    const [first, second] = template.fields.map((field) => field.id);
    expect(first).toBe("a".repeat(64));
    expect(second).toBe(`${"a".repeat(62)}-2`);
    expect(new Set([first, second]).size).toBe(2);
  });
});

describe("checkIntake", () => {
  const answers = {
    "title-field": "Summary",
    details: "Steps",
    area: "Board",
    browsers: ["Chrome"],
    checks: ["I searched first"],
  };

  it("refuses a title on more than one line, and keeps the prefix and the title within GitHub's 256 characters", () => {
    expect(checkIntake(CHECK, { title: "Two\nlines", answers })).toEqual({
      ok: false,
      errors: { title: "Use one line of text for the title." },
    });
    const prefixed = parseIntakeTemplate("t", `name: N\ndescription: D\ntitle: "${"P".repeat(100)}"\nbody:\n  - type: input\n    attributes:\n      label: A\n`);
    expect(checkIntake(prefixed, { title: "t".repeat(156), answers: { a: "x" } })).toMatchObject({ ok: true });
    expect(checkIntake(prefixed, { title: "t".repeat(157), answers: { a: "x" } })).toEqual({
      ok: false,
      errors: { title: "Use at most 156 characters for the title." },
    });
  });

  it("accepts complete answers and builds the title and the body", () => {
    expect(checkIntake(CHECK, { title: "Board does not load", answers })).toEqual({
      ok: true,
      title: "[Bug]: Board does not load",
      body:
        "### Short summary\n\nSummary\n\n### Details\n\nSteps\n\n### Area\n\nBoard\n\n### Browsers\n\nChrome\n\n### Checks\n\n- [x] I searched first\n- [ ] I can reproduce it",
    });
  });

  it("trims the title, requires it, and allows at most 200 characters", () => {
    expect(checkIntake(CHECK, { title: "  Board  ", answers })).toMatchObject({ ok: true, title: "[Bug]: Board" });
    for (const title of ["", "   ", undefined, 42]) {
      expect(checkIntake(CHECK, { title, answers })).toEqual({ ok: false, errors: { title: "Enter a title." } });
    }
    expect(checkIntake(CHECK, { title: "t".repeat(201), answers })).toEqual({
      ok: false,
      errors: { title: "Use at most 200 characters for the title." },
    });
    expect(checkIntake(CHECK, { title: "t".repeat(200), answers }).ok).toBe(true);
  });

  it("requires a non-blank input and caps an input at 500 characters", () => {
    const blank = { ...answers, "title-field": "   " };
    expect(checkIntake(CHECK, { title: "T", answers: blank })).toEqual({
      ok: false,
      errors: { "title-field": "This field is required." },
    });
    const long = { ...answers, "title-field": "s".repeat(501) };
    expect(checkIntake(CHECK, { title: "T", answers: long })).toEqual({
      ok: false,
      errors: { "title-field": "Use at most 500 characters." },
    });
    expect(checkIntake(CHECK, { title: "T", answers: { ...answers, "title-field": "s".repeat(500) } }).ok).toBe(true);
  });

  it("caps a textarea at 20000 characters and lets an optional one be left out", () => {
    expect(checkIntake(CHECK, { title: "T", answers: { ...answers, details: "d".repeat(20001) } })).toEqual({
      ok: false,
      errors: { details: "Use at most 20000 characters." },
    });
    const { details: _omitted, ...withoutDetails } = answers;
    const result = checkIntake(CHECK, { title: "T", answers: { ...withoutDetails, details: "d".repeat(20000) } });
    expect(result.ok).toBe(true);
    const missing = checkIntake(CHECK, { title: "T", answers: withoutDetails });
    expect(missing.ok && missing.body).toContain("### Details\n\n_No response_");
  });

  it("checks a single dropdown: a listed option, required, and a string", () => {
    const check = (area: unknown) => checkIntake(CHECK, { title: "T", answers: { ...answers, area } });
    expect(check("Other")).toEqual({ ok: false, errors: { area: "Choose only options from the list." } });
    expect(check(["Board"])).toEqual({ ok: false, errors: { area: "Choose only options from the list." } });
    expect(check(undefined)).toEqual({ ok: false, errors: { area: "This field is required." } });
    expect(check("Planning").ok).toBe(true);
  });

  it("checks a multiple dropdown: a list of listed options, joined in the order sent with duplicates dropped", () => {
    const check = (browsers: unknown) => checkIntake(CHECK, { title: "T", answers: { ...answers, browsers } });
    expect(check("Chrome")).toEqual({ ok: false, errors: { browsers: "Choose only options from the list." } });
    expect(check(["Chrome", "Edge"])).toEqual({ ok: false, errors: { browsers: "Choose only options from the list." } });
    const result = check(["Safari", "Chrome", "Safari"]);
    expect(result.ok && result.body).toContain("### Browsers\n\nSafari, Chrome\n\n");
    const none = check(undefined);
    expect(none.ok && none.body).toContain("### Browsers\n\n_No response_");
  });

  it("requires a multiple dropdown to have a choice when the field is required", () => {
    const template = parseIntakeTemplate(
      "t",
      withBody("  - type: dropdown\n    id: pick\n    attributes:\n      label: Pick\n      multiple: true\n      options: [A, B]\n    validations:\n      required: true\n"),
    );
    expect(checkIntake(template, { title: "T", answers: { pick: [] } })).toEqual({ ok: false, errors: { pick: "This field is required." } });
    expect(checkIntake(template, { title: "T", answers: { pick: ["B"] } }).ok).toBe(true);
  });

  it("checks checkboxes: listed options only, a list, and every required option", () => {
    const check = (checks: unknown) => checkIntake(CHECK, { title: "T", answers: { ...answers, checks } });
    expect(check(["Other"])).toEqual({ ok: false, errors: { checks: "Choose only options from the list." } });
    expect(check("I searched first")).toEqual({ ok: false, errors: { checks: "Choose only options from the list." } });
    expect(check(["I can reproduce it"])).toEqual({ ok: false, errors: { checks: "Check every option marked as required." } });
    expect(check([])).toEqual({ ok: false, errors: { checks: "Check every option marked as required." } });
    expect(check(["I searched first", "I can reproduce it"]).ok).toBe(true);
  });

  it("ignores answer keys that the template does not ask for", () => {
    const result = checkIntake(CHECK, { title: "T", answers: { ...answers, "not-a-field": "x", constructor: "y" } });
    expect(result.ok).toBe(true);
  });

  it("treats answers that are not an object as nothing answered", () => {
    for (const given of [null, "text", ["list"], undefined]) {
      const result = checkIntake(CHECK, { title: "T", answers: given });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(Object.keys(result.errors).sort()).toEqual(["area", "checks", "title-field"]);
    }
  });

  it("stops a body over 60000 characters on the first field that takes it past the limit", () => {
    const big = parseIntakeTemplate(
      "big",
      withBody(
        "  - type: textarea\n    id: a\n    attributes:\n      label: A\n  - type: textarea\n    id: b\n    attributes:\n      label: B\n  - type: textarea\n    id: c\n    attributes:\n      label: C\n",
      ),
    );
    const text = "x".repeat(20000);
    expect(checkIntake(big, { title: "T", answers: { a: text, b: text, c: text } })).toEqual({
      ok: false,
      errors: { c: "These answers make the issue too long. Shorten this field." },
    });
  });

  it("accepts a body of exactly 60000 characters", () => {
    const big = parseIntakeTemplate(
      "big",
      withBody(
        "  - type: textarea\n    id: a\n    attributes:\n      label: A\n  - type: textarea\n    id: b\n    attributes:\n      label: B\n  - type: textarea\n    id: c\n    attributes:\n      label: C\n",
      ),
    );
    const result = checkIntake(big, { title: "T", answers: { a: "x".repeat(20000), b: "x".repeat(20000), c: "x".repeat(19975) } });
    expect(result.ok && result.body.length).toBe(60000);
  });
});

describe("renderIntakeBody", () => {
  it("writes a heading and a value for each field, in template order, and skips markdown", () => {
    expect(
      renderIntakeBody(CHECK, {
        "title-field": "Summary",
        details: "Steps",
        area: "Board",
        browsers: ["Chrome", "Safari"],
        checks: ["I can reproduce it"],
      }),
    ).toBe(
      "### Short summary\n\nSummary\n\n### Details\n\nSteps\n\n### Area\n\nBoard\n\n### Browsers\n\nChrome, Safari\n\n### Checks\n\n- [ ] I searched first\n- [x] I can reproduce it",
    );
  });

  it("writes _No response_ for an empty input, a missing textarea, and a multiple dropdown with no choice", () => {
    expect(renderIntakeBody(CHECK, {})).toBe(
      "### Short summary\n\n_No response_\n\n### Details\n\n_No response_\n\n### Area\n\n_No response_\n\n### Browsers\n\n_No response_\n\n### Checks\n\n- [ ] I searched first\n- [ ] I can reproduce it",
    );
  });

  it("trims a value the same way the check does", () => {
    expect(renderIntakeBody(CHECK, { "title-field": "  Summary  " })).toMatch(/^### Short summary\n\nSummary\n\n/);
  });

  it("returns an empty body when the template has only markdown", () => {
    const template: IntakeTemplate = parseIntakeTemplate("t", withBody("  - type: markdown\n    attributes:\n      value: Hi\n"));
    expect(renderIntakeBody(template, {})).toBe("");
  });
});
