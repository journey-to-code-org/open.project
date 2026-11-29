import { describe, expect, it } from "vitest";
import { ruleDefOf, toStoredDefinition, validateRule } from "./rule";

const valid = () => ({
  projectNodeId: "PVT_project1",
  owner: "acme",
  name: "Merged to Done",
  trigger: "pull_request.merged",
  actions: [{ type: "set_status", fieldId: "PVTSSF_status", optionId: "opt_done" }],
});

const errorsOf = (input: unknown): string[] => {
  const r = validateRule(input);
  if (r.ok) throw new Error("expected the rule to be refused");
  return r.errors;
};

describe("validateRule", () => {
  it("accepts a rule with each trigger and both action types", () => {
    for (const trigger of ["pull_request.opened", "pull_request.merged", "issue.closed"]) {
      const r = validateRule({
        ...valid(),
        trigger,
        actions: [
          { type: "set_status", fieldId: "F1", optionId: "O1" },
          { type: "set_field", fieldId: "F2", value: { number: 3 } },
        ],
      });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.rule.trigger).toBe(trigger);
    }
  });

  it("refuses an unknown trigger", () => {
    expect(errorsOf({ ...valid(), trigger: "project_item.edited" }).join()).toMatch(/trigger must be one of/);
    expect(errorsOf({ ...valid(), trigger: "pull_request.closed" }).join()).toMatch(/trigger must be one of/);
  });

  it("refuses zero actions", () => {
    expect(errorsOf({ ...valid(), actions: [] }).join()).toMatch(/at least 1 action/);
  });

  it("refuses six actions and accepts five", () => {
    const action = (i: number) => ({ type: "set_field", fieldId: `F${i}`, value: { text: "x" } });
    expect(errorsOf({ ...valid(), actions: [1, 2, 3, 4, 5, 6].map(action) }).join()).toMatch(/at most 5 actions/);
    expect(validateRule({ ...valid(), actions: [1, 2, 3, 4, 5].map(action) }).ok).toBe(true);
  });

  it("refuses a name longer than 80 characters, and an empty one", () => {
    expect(errorsOf({ ...valid(), name: "x".repeat(81) }).join()).toMatch(/at most 80 characters/);
    expect(validateRule({ ...valid(), name: "x".repeat(80) }).ok).toBe(true);
    expect(errorsOf({ ...valid(), name: "   " }).join()).toMatch(/must not be empty/);
  });

  it("refuses unknown action types, bad ids, bad values and two actions on one field", () => {
    expect(errorsOf({ ...valid(), actions: [{ type: "merge", fieldId: "F" }] }).join()).toMatch(/type must be one of/);
    expect(errorsOf({ ...valid(), actions: [{ type: "set_status", fieldId: "bad id!", optionId: "O" }] }).join()).toMatch(/fieldId/);
    expect(errorsOf({ ...valid(), actions: [{ type: "set_field", fieldId: "F", value: { text: "a", number: 1 } }] }).join()).toMatch(/exactly one/);
    expect(errorsOf({ ...valid(), actions: [{ type: "set_field", fieldId: "F", value: { date: "29/11/2026" } }] }).join()).toMatch(/not a valid value/);
    expect(errorsOf({ ...valid(), actions: [{ type: "set_field", fieldId: "F", value: { colour: "red" } }] }).join()).toMatch(/unknown key/);
    expect(
      errorsOf({
        ...valid(),
        actions: [
          { type: "set_status", fieldId: "F", optionId: "O1" },
          { type: "set_field", fieldId: "F", value: { singleSelectOptionId: "O2" } },
        ],
      }).join(),
    ).toMatch(/different field/);
  });

  it("refuses unknown rule keys and a bad owner or project id", () => {
    expect(errorsOf({ ...valid(), merge: true }).join()).toMatch(/unknown keys: merge/);
    expect(errorsOf({ ...valid(), owner: "-bad" }).join()).toMatch(/owner/);
    expect(errorsOf({ ...valid(), projectNodeId: "" }).join()).toMatch(/projectNodeId/);
    expect(errorsOf(null)).toEqual(["rule must be an object"]);
  });

  it("round-trips through the stored definition, and a corrupted row reads back as null", () => {
    const r = validateRule(valid());
    if (!r.ok) throw new Error("valid");
    const row = {
      id: "rule-0001",
      owner: "acme",
      projectNodeId: "PVT_project1",
      name: "Merged to Done",
      enabled: true,
      definition: toStoredDefinition(r.rule),
      createdBy: 1,
      disabledReason: null,
      createdAt: 0,
      updatedAt: 0,
    };
    expect(ruleDefOf(row)).toEqual(r.rule);
    expect(ruleDefOf({ ...row, definition: { trigger: "pull_request.merged", actions: [] } })).toBeNull();
    expect(ruleDefOf({ ...row, definition: "nonsense" })).toBeNull();
  });
});
