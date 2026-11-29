// The rule model and its validation (DESIGN.md 4.7). Pure: no I/O.
import type { FieldValueInput } from "@open-project/core";
import type { AutomationRule } from "@open-project/store";
import { ACTION_TYPES, MAX_ACTIONS, MAX_NAME_LENGTH, MIN_ACTIONS, TRIGGERS, type TriggerKind } from "./catalog";

export type { TriggerKind } from "./catalog";

export type ActionDef =
  | { type: "set_status"; fieldId: string; optionId: string }
  | { type: "set_field"; fieldId: string; value: FieldValueInput };

/** 1 to 5 actions; name 1 to 80 characters. */
export interface AutomationRuleDef {
  projectNodeId: string;
  owner: string;
  name: string;
  trigger: TriggerKind;
  actions: ActionDef[];
}

/** What the store keeps in automation_rules.definition. Ids only: no titles or values read from GitHub (ADR 0001). */
export interface StoredDefinition {
  trigger: TriggerKind;
  actions: ActionDef[];
}

// The same patterns as the route fragments (DESIGN.md 5.0).
const NODE = /^[A-Za-z0-9_=-]{1,100}$/;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 65_536;
const MAX_MULTI = 50;

const RULE_KEYS = ["projectNodeId", "owner", "name", "trigger", "actions"];
const VALUE_KEYS = ["text", "number", "date", "singleSelectOptionId", "multiSelectOptionIds", "iterationId"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function unknownKeys(o: Record<string, unknown>, allowed: string[]): string[] {
  return Object.keys(o).filter((k) => !allowed.includes(k));
}

function validateValue(v: unknown, where: string, errors: string[]): FieldValueInput | null {
  if (!isRecord(v)) {
    errors.push(`${where}.value must be an object`);
    return null;
  }
  const keys = Object.keys(v);
  if (keys.length !== 1) {
    errors.push(`${where}.value must have exactly one of ${VALUE_KEYS.join(", ")}`);
    return null;
  }
  const key = keys[0]!;
  const raw = v[key];
  switch (key) {
    case "text":
      if (typeof raw === "string" && raw.length <= MAX_TEXT) return { text: raw };
      break;
    case "number":
      if (typeof raw === "number" && Number.isFinite(raw)) return { number: raw };
      break;
    case "date":
      if (typeof raw === "string" && YMD.test(raw)) return { date: raw };
      break;
    case "singleSelectOptionId":
      if (typeof raw === "string" && NODE.test(raw)) return { singleSelectOptionId: raw };
      break;
    case "iterationId":
      if (typeof raw === "string" && NODE.test(raw)) return { iterationId: raw };
      break;
    case "multiSelectOptionIds":
      if (Array.isArray(raw) && raw.length <= MAX_MULTI && raw.every((x) => typeof x === "string" && NODE.test(x))) {
        return { multiSelectOptionIds: [...(raw as string[])] };
      }
      break;
    default:
      errors.push(`${where}.value has an unknown key: ${key.slice(0, 40)}`);
      return null;
  }
  errors.push(`${where}.value.${key} is not a valid value`);
  return null;
}

function validateAction(a: unknown, where: string, errors: string[]): ActionDef | null {
  if (!isRecord(a)) {
    errors.push(`${where} must be an object`);
    return null;
  }
  if (typeof a.type !== "string" || !(ACTION_TYPES as readonly string[]).includes(a.type)) {
    errors.push(`${where}.type must be one of ${ACTION_TYPES.join(", ")}`);
    return null;
  }
  const before = errors.length;
  if (typeof a.fieldId !== "string" || !NODE.test(a.fieldId)) errors.push(`${where}.fieldId must be a node id`);
  if (a.type === "set_status") {
    const extra = unknownKeys(a, ["type", "fieldId", "optionId"]);
    if (extra.length) errors.push(`${where} has unknown keys: ${extra.join(", ").slice(0, 80)}`);
    if (typeof a.optionId !== "string" || !NODE.test(a.optionId)) errors.push(`${where}.optionId must be a node id`);
    if (errors.length > before) return null;
    return { type: "set_status", fieldId: a.fieldId as string, optionId: a.optionId as string };
  }
  const extra = unknownKeys(a, ["type", "fieldId", "value"]);
  if (extra.length) errors.push(`${where} has unknown keys: ${extra.join(", ").slice(0, 80)}`);
  const value = validateValue(a.value, where, errors);
  if (errors.length > before || !value) return null;
  return { type: "set_field", fieldId: a.fieldId as string, value };
}

/** Validates a rule. Every problem is reported, so a form can show them all at once. */
export function validateRule(input: unknown): { ok: true; rule: AutomationRuleDef } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["rule must be an object"] };

  const extra = unknownKeys(input, RULE_KEYS);
  if (extra.length) errors.push(`rule has unknown keys: ${extra.join(", ").slice(0, 80)}`);

  if (typeof input.projectNodeId !== "string" || !NODE.test(input.projectNodeId)) errors.push("projectNodeId must be a node id");
  if (typeof input.owner !== "string" || !OWNER.test(input.owner)) errors.push("owner must be a GitHub login");

  let name = "";
  if (typeof input.name !== "string") errors.push("name must be a string");
  else {
    name = input.name.trim();
    if (name.length < 1) errors.push("name must not be empty");
    else if (name.length > MAX_NAME_LENGTH) errors.push(`name must be at most ${MAX_NAME_LENGTH} characters`);
  }

  if (typeof input.trigger !== "string" || !Object.prototype.hasOwnProperty.call(TRIGGERS, input.trigger)) {
    errors.push(`trigger must be one of ${Object.keys(TRIGGERS).join(", ")}`);
  }

  const actions: ActionDef[] = [];
  if (!Array.isArray(input.actions)) errors.push("actions must be an array");
  else if (input.actions.length < MIN_ACTIONS) errors.push(`a rule needs at least ${MIN_ACTIONS} action`);
  else if (input.actions.length > MAX_ACTIONS) errors.push(`a rule has at most ${MAX_ACTIONS} actions`);
  else {
    input.actions.forEach((a, i) => {
      const action = validateAction(a, `actions[${i}]`, errors);
      if (action) actions.push(action);
    });
    const fields = actions.map((a) => a.fieldId);
    if (new Set(fields).size !== fields.length) errors.push("each action must set a different field");
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    rule: {
      projectNodeId: input.projectNodeId as string,
      owner: input.owner as string,
      name,
      trigger: input.trigger as TriggerKind,
      actions,
    },
  };
}

/** The definition column for a validated rule. */
export function toStoredDefinition(rule: AutomationRuleDef): StoredDefinition {
  return { trigger: rule.trigger, actions: rule.actions.map((a) => structuredClone(a)) };
}

/**
 * Reads a stored rule back through validation. A row that no longer validates (hand-edited, or from an
 * older shape) returns null, and the runner never acts on it.
 */
export function ruleDefOf(row: AutomationRule): AutomationRuleDef | null {
  const def = isRecord(row.definition) ? row.definition : {};
  const parsed = validateRule({ projectNodeId: row.projectNodeId, owner: row.owner, name: row.name, trigger: def.trigger, actions: def.actions });
  return parsed.ok ? parsed.rule : null;
}
