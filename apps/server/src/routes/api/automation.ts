// Automation rule routes (DESIGN.md 5.8, WP-AUTOMATION, ADR 0011). Handlers act as the signed-in person
// (ADR 0003), so GitHub decides what they may read. Rules are stored as ids and settings only; nothing read
// from GitHub is kept (ADR 0001). The runs themselves happen in the workflow task, as the rule's creator.
//
// - List and runs: anyone who can read the project.
// - Create: the caller must be able to read and write the project (403 otherwise). A project with items in a
//   repository that refuses automation (REPO_GATES denyAutomation, or potomac-hq) is refused with 422.
// - Update and delete: only the rule's creator (403 otherwise).
//
// Fastify strips unknown keys (removeAdditional), so a oneOf would lose keys while trying each branch. The
// action schema is one object, and validateRule then checks each action exactly.
import { randomUUID } from "node:crypto";
import { GateFailedError, GraphQLRequestError, NotFoundError, parseRepoGates, type ActingGateways, type Project, type RepoGateConfig } from "@open-project/core";
import type { AutomationRule, AutomationRun } from "@open-project/store";
import type { FastifyInstance, FastifyReply } from "fastify";
// The workspace link for @open-project/automation is not installed yet (see the WP-AUTOMATION report), so
// the package is imported by path. Switch to "@open-project/automation" once apps/server depends on it.
import {
  MAX_ACTIONS,
  MAX_NAME_LENGTH,
  TRIGGER_KINDS,
  deniedRepositoriesIn,
  ruleDefOf,
  toStoredDefinition,
  validateRule,
  type ActionDef,
} from "@open-project/automation";
import { fragments, sanitize, type ApiOptions } from "./shared";

const { node, ymd } = fragments;

/** The FieldValueInput schema of section 5.1: exactly one key. */
const fieldValueSchema = {
  type: "object",
  minProperties: 1,
  maxProperties: 1,
  additionalProperties: false,
  properties: {
    text: { type: "string", maxLength: 65536 },
    number: { type: "number" },
    date: ymd,
    singleSelectOptionId: node,
    multiSelectOptionIds: { type: "array", maxItems: 50, items: node },
    iterationId: node,
  },
} as const;
const ruleId = { type: "string", pattern: "^[A-Za-z0-9-]{8,64}$" } as const;
const ruleName = { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH, pattern: "\\S" } as const;

const actionSchema = {
  type: "object",
  required: ["type", "fieldId"],
  additionalProperties: false,
  properties: {
    type: { type: "string", enum: ["set_status", "set_field"] },
    fieldId: node,
    optionId: node,
    value: fieldValueSchema,
  },
  allOf: [
    { if: { properties: { type: { const: "set_status" } } }, then: { required: ["optionId"] } },
    { if: { properties: { type: { const: "set_field" } } }, then: { required: ["value"] } },
  ],
} as const;

const createSchema = {
  type: "object",
  required: ["projectId", "name", "trigger", "actions"],
  additionalProperties: false,
  properties: {
    projectId: node,
    name: ruleName,
    trigger: { type: "string", enum: TRIGGER_KINDS },
    actions: { type: "array", minItems: 1, maxItems: MAX_ACTIONS, items: actionSchema },
  },
} as const;

const updateSchema = {
  type: "object",
  minProperties: 1,
  additionalProperties: false,
  properties: { enabled: { type: "boolean" }, name: ruleName },
} as const;

const idParams = { type: "object", required: ["id"], properties: { id: ruleId } } as const;

/** What the routes return for a rule. createdBy is reduced to whether the caller made it. */
export interface RuleView {
  id: string;
  projectNodeId: string;
  name: string;
  trigger: string | null;
  actions: ActionDef[];
  enabled: boolean;
  disabledReason: string | null;
  createdByViewer: boolean;
  createdAt: number;
  updatedAt: number;
}

export function toRuleView(r: AutomationRule, viewer: number): RuleView {
  const def = ruleDefOf(r);
  return {
    id: r.id,
    projectNodeId: r.projectNodeId,
    name: r.name,
    trigger: def?.trigger ?? null,
    actions: def?.actions ?? [],
    enabled: r.enabled,
    disabledReason: r.disabledReason,
    createdByViewer: r.createdBy === viewer,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function runView(r: AutomationRun) {
  return {
    id: r.id,
    deliveryId: r.deliveryId,
    nodeId: r.nodeId,
    status: r.status,
    error: r.error === null ? null : sanitize(r.error, "Failed"),
    createdAt: r.createdAt,
  };
}

const forbidden = (reply: FastifyReply, error: string) => reply.code(403).send({ error });

const isNotReadable = (err: unknown) => err instanceof NotFoundError || (err instanceof GraphQLRequestError && err.type === "NOT_FOUND");

/** Field and option ids must belong to the project, so a rule cannot point at another board's fields. */
function unknownTargets(project: Project, actions: ActionDef[]): string | null {
  for (const a of actions) {
    const field = project.fields.find((f) => f.id === a.fieldId);
    if (!field) return `The field ${a.fieldId} is not in this project`;
    const optionId = a.type === "set_status" ? a.optionId : a.value.singleSelectOptionId;
    if (optionId !== undefined && !(field.options ?? []).some((o) => o.id === optionId)) return `The option ${optionId} is not in that field`;
    const iterationId = a.type === "set_field" ? a.value.iterationId : undefined;
    if (iterationId !== undefined && !(field.iterations ?? []).some((i) => i.id === iterationId)) return `The iteration ${iterationId} is not in that field`;
    const multi = a.type === "set_field" ? a.value.multiSelectOptionIds : undefined;
    if (multi?.some((id) => !(field.options ?? []).some((o) => o.id === id))) return "An option is not in that field";
  }
  return null;
}

export async function automationRoutes(app: FastifyInstance, opts: ApiOptions & { repoGates?: RepoGateConfig[] }) {
  // REPO_GATES arrives in opts from main.ts; when absent (tests) it is read from the environment, so
  // denyAutomation applies either way (potomac-hq is refused regardless; D34).
  const gates: readonly RepoGateConfig[] = opts.repoGates ?? parseRepoGates(process.env.REPO_GATES);
  const gateways = (githubId: number | null): Promise<ActingGateways> => opts.github.forUser(githubId!);

  app.get<{ Querystring: { projectId: string } }>(
    "/api/automations",
    { schema: { querystring: { type: "object", required: ["projectId"], additionalProperties: false, properties: { projectId: node } } } },
    async (req) => {
      const gw = await gateways(req.githubId);
      await gw.projects.getProjectOwner(req.query.projectId); // read check: 404 when the caller cannot read it
      const rules = await opts.store.rulesForProject(req.query.projectId);
      return rules.map((r) => toRuleView(r, req.githubId!));
    },
  );

  app.post<{ Body: { projectId: string; name: string; trigger: string; actions: unknown[] } }>(
    "/api/automations",
    { schema: { body: createSchema } },
    async (req, reply) => {
      const { projectId } = req.body;
      const gw = await gateways(req.githubId);
      let owner: string;
      try {
        owner = await gw.projects.getProjectOwner(projectId);
      } catch (err) {
        if (isNotReadable(err)) return forbidden(reply, "You need read and write access to this project");
        throw err;
      }
      // ProjectV2.viewerCanUpdate (schema:25451): GitHub's answer to whether the caller can change the project.
      if (!(await gw.projects.viewerCanUpdate(projectId))) return forbidden(reply, "You need read and write access to this project");

      const parsed = validateRule({ projectNodeId: projectId, owner, name: req.body.name, trigger: req.body.trigger, actions: req.body.actions });
      if (!parsed.ok) return reply.code(400).send({ error: parsed.errors.join("; ").slice(0, 500) });

      const project = await gw.projects.getProject(projectId, "include");
      const denied = deniedRepositoriesIn(project.items, gates);
      if (denied.length) throw new GateFailedError("deny-automation", `Automation is not allowed on ${denied.join(", ")}`);
      const unknown = unknownTargets(project, parsed.rule.actions);
      if (unknown) return reply.code(400).send({ error: unknown });

      const now = Date.now();
      const rule: AutomationRule = {
        id: randomUUID(),
        owner,
        projectNodeId: projectId,
        name: parsed.rule.name,
        enabled: true,
        definition: toStoredDefinition(parsed.rule),
        createdBy: req.githubId!,
        disabledReason: null,
        createdAt: now,
        updatedAt: now,
      };
      await opts.store.saveRule(rule);
      return reply.code(201).send({ id: rule.id });
    },
  );

  app.patch<{ Params: { id: string }; Body: { enabled?: boolean; name?: string } }>(
    "/api/automations/:id",
    { schema: { params: idParams, body: updateSchema } },
    async (req, reply) => {
      const rule = await opts.store.getRule(req.params.id);
      if (!rule) throw new NotFoundError("Automation rule");
      if (rule.createdBy !== req.githubId) return forbidden(reply, "Only the person who created this rule can change it");
      const { enabled, name } = req.body;
      if (enabled === undefined && name === undefined) return reply.code(400).send({ error: "Nothing to update" });
      const next: AutomationRule = { ...rule, updatedAt: Date.now() };
      if (name !== undefined) next.name = name.trim();
      if (enabled !== undefined) {
        next.enabled = enabled;
        // Re-enabling is the creator's decision, so it clears a pause reason (paused_reauth, logout).
        next.disabledReason = null;
      }
      await opts.store.saveRule(next);
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: { id: string } }>("/api/automations/:id", { schema: { params: idParams } }, async (req, reply) => {
    const rule = await opts.store.getRule(req.params.id);
    if (!rule) throw new NotFoundError("Automation rule");
    if (rule.createdBy !== req.githubId) return forbidden(reply, "Only the person who created this rule can delete it");
    await opts.store.deleteRule(rule.id);
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: number } }>(
    "/api/automations/:id/runs",
    {
      schema: {
        params: idParams,
        querystring: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 50, default: 20 } } },
      },
    },
    async (req) => {
      const rule = await opts.store.getRule(req.params.id);
      if (!rule) throw new NotFoundError("Automation rule");
      const gw = await gateways(req.githubId);
      await gw.projects.getProjectOwner(rule.projectNodeId); // read check (DESIGN.md 5.8)
      const runs = await opts.store.listRuns(rule.id, req.query.limit ?? 20);
      // Runs were recorded as the rule's creator. A run whose issue or pull request this caller cannot read
      // is left out entirely: its node id, outcome and time would tell a project reader about content in a
      // repository they cannot see (DESIGN.md rule 2).
      const visible = await Promise.all(runs.map((r) => (r.nodeId === null ? true : opts.github.contentReadable(req.githubId!, r.nodeId))));
      return runs.filter((_r, i) => visible[i]).map(runView);
    },
  );
}
