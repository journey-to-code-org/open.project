// Project routes (DESIGN.md 5.1; WP-WEB-PROJECTS). Every handler acts as the signed-in person (ADR 0003),
// so GitHub decides what they may read and write. Nothing read here is stored (ADR 0001).
//
// Rules applied here:
// - Every :itemId route checks that the item belongs to the project in the path (assertItemInProject;
//   DESIGN.md 5.0, rules 14 and 22). The check reads the item as the caller, so an unreadable item is a 404.
// - Field rename and delete take only a field id in GitHub's mutation, so they also check that the field
//   belongs to the path project.
// - Promote to a PUBLIC repository needs visibilityConfirm: "PUBLIC", checked against repository.visibility
//   read as the caller (section 5.0, D37). A missing value returns 422.
// - Draft creation and draft edits on a public project (ProjectV2.public, read as the caller) need
//   visibilityConfirm: "PUBLIC" too (section 5.0, D48). A missing value returns 422 with gate "visibility".
// - Assignee changes (set assignees, assign-me) on an issue or pull request in a PUBLIC repository need
//   visibilityConfirm: "PUBLIC", checked against repository.visibility read as the caller, exactly as the
//   issue route does (rule 6). The rule does not depend on which route the client uses.
//
// Fastify strips unknown keys (removeAdditional) before handlers run, so bodies that must not be empty are
// checked again in the handler.
import {
  MAX_ACTIVE_ITERATIONS,
  MAX_FIELD_OPTIONS,
  MAX_ITERATION_DAYS,
  GateFailedError,
  InvalidInputError,
  ListTruncatedError,
  type ActingGateways,
  type FieldValueInput,
  type IterationEdit,
  type OptionEdit,
  type NewFieldInput,
} from "@open-project/core";
import type { FastifyInstance, FastifyReply } from "fastify";
import { assertVisibilityConfirmed } from "./repos";
import { assertItemInProject, fragments, ItemNotInProjectError, type ApiOptions } from "./shared";

const { node, owner: ownerSchema, num, title: titleSchema, body: bodySchema, ymd } = fragments;

/** A title that is not only whitespace. The gateway trims and would refuse a blank title. */
const title = { ...titleSchema, pattern: "\\S" } as const;
const fieldName = { type: "string", minLength: 1, maxLength: 50, pattern: "\\S" } as const;
const OPTION_COLORS = ["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"] as const;
/** Option and iteration ids are short strings (ProjectV2SingleSelectFieldOption.id is a String, not an ID). */
const optionId = { type: "string", minLength: 1, maxLength: 100 } as const;

const params = (...names: ("id" | "itemId" | "fieldId")[]) => ({
  type: "object",
  required: names,
  properties: Object.fromEntries(names.map((n) => [n, node])),
});

/** The FieldValueInput schema of section 5.1: exactly one key. */
export const fieldValueSchema = {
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

const optionList = {
  type: "array",
  minItems: 1,
  maxItems: 50,
  items: {
    type: "object",
    required: ["name", "color"],
    additionalProperties: false,
    properties: {
      name: fieldName,
      color: { type: "string", enum: OPTION_COLORS },
      description: { type: "string", maxLength: 100 },
    },
  },
} as const;

/**
 * Section 5.1 describes a oneOf. Fastify's removeAdditional would strip keys while trying each branch, so the
 * schema is one object with conditional requirements, and the handler builds the exact NewFieldInput.
 */
const newFieldSchema = {
  type: "object",
  required: ["name", "dataType"],
  additionalProperties: false,
  properties: {
    name: fieldName,
    dataType: { type: "string", enum: ["TEXT", "NUMBER", "DATE", "SINGLE_SELECT", "MULTI_SELECT", "ITERATION"] },
    options: optionList,
    startDate: ymd,
    durationDays: { type: "integer", minimum: 1, maximum: 90 },
    count: { type: "integer", minimum: 1, maximum: 52 },
  },
  allOf: [
    { if: { properties: { dataType: { enum: ["SINGLE_SELECT", "MULTI_SELECT"] } } }, then: { required: ["options"] } },
    { if: { properties: { dataType: { const: "ITERATION" } } }, then: { required: ["startDate", "durationDays", "count"] } },
  ],
} as const;

interface NewFieldBody {
  name: string;
  dataType: NewFieldInput["dataType"];
  options?: { name: string; color: string; description?: string }[];
  startDate?: string;
  durationDays?: number;
  count?: number;
}

/** Builds the NewFieldInput for the data type and refuses keys that belong to another type. */
export function toNewField(body: NewFieldBody): NewFieldInput | string {
  const { name, dataType } = body;
  const hasOptions = body.options !== undefined;
  const hasIteration = body.startDate !== undefined || body.durationDays !== undefined || body.count !== undefined;
  switch (dataType) {
    case "TEXT":
    case "NUMBER":
    case "DATE":
      if (hasOptions || hasIteration) return `${dataType} fields take only a name`;
      return { name, dataType };
    case "SINGLE_SELECT":
    case "MULTI_SELECT":
      if (hasIteration || !body.options) return `${dataType} fields take a name and options`;
      return { name, dataType, options: body.options };
    case "ITERATION":
      if (hasOptions || body.startDate === undefined || body.durationDays === undefined || body.count === undefined) {
        return "ITERATION fields take a name, startDate, durationDays and count";
      }
      return { name, dataType, startDate: body.startDate, durationDays: body.durationDays, count: body.count };
  }
}

/** True when a body that the schema said must have keys arrived empty after Fastify stripped unknown keys. */
function emptyBody(body: object | undefined): boolean {
  return !body || Object.values(body).every((v) => v === undefined);
}

function badRequest(reply: FastifyReply, error: string) {
  return reply.code(400).send({ error });
}

const visibilityConfirm = { type: "string", enum: ["PUBLIC"] } as const;

/** A draft on a public project can be read by anyone, so the write needs visibilityConfirm (D48, section 5.0). */
async function requirePublicProjectConfirm(gw: ActingGateways["projects"], projectId: string, confirm: string | undefined): Promise<void> {
  if (confirm === "PUBLIC") return;
  if (await gw.isPublic(projectId)) {
    throw new GateFailedError("visibility", "This project is public. Confirm that the draft's title and body may be published.");
  }
}

export async function projectRoutes(app: FastifyInstance, opts: ApiOptions) {
  const gateways = (githubId: number | null): Promise<ActingGateways> => opts.github.forUser(githubId!);
  const projects = async (githubId: number | null) => (await gateways(githubId)).projects;

  // Gateway validation errors are client errors. Everything else goes to the API's shared mapping.
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof InvalidInputError) return reply.code(400).send({ error: err.message });
    if (err instanceof ListTruncatedError) return reply.code(422).send({ error: err.message });
    throw err;
  });

  /** Checks the item, then runs the write. Used by every :itemId route. */
  const forItem = async (githubId: number | null, projectId: string, itemId: string) => {
    const gw = await projects(githubId);
    await assertItemInProject(gw, projectId, itemId);
    return gw;
  };

  /**
   * As forItem, then for an issue or pull request in a PUBLIC repository requires visibilityConfirm
   * (rule 6, section 5.0). Visibility is read fresh as the caller, never trusted from the client.
   */
  const forPublicContentWrite = async (githubId: number | null, projectId: string, itemId: string, confirm: unknown) => {
    const g = await gateways(githubId);
    const item = await g.projects.getItem(itemId);
    if (item.project.id !== projectId) throw new ItemNotInProjectError();
    const content = item.content as typeof item.content | undefined;
    if (content?.type === "ISSUE" || content?.type === "PULL_REQUEST") {
      const [owner, name] = content.repository.split("/");
      assertVisibilityConfirmed(await g.repos.getRepo(owner!, name!), confirm);
    }
    return g.projects;
  };

  /** Rename and delete take only a field id, so the field must be one of the path project's fields (fields-only read). */
  const forField = async (githubId: number | null, projectId: string, fieldId: string) => {
    const gw = await projects(githubId);
    const fields = await gw.getProjectFields(projectId);
    return { gw, missing: !fields.some((f) => f.id === fieldId) };
  };

  // ---- owners ----

  app.get<{ Params: { owner: string } }>(
    "/api/owners/:owner/projects",
    { schema: { params: { type: "object", required: ["owner"], properties: { owner: ownerSchema } } } },
    async (req) => {
      const [list, installationId] = await Promise.all([
        (await projects(req.githubId)).listProjects(req.params.owner),
        opts.github.installationIdForOwner(req.params.owner),
      ]);
      return { projects: list, installed: installationId !== null };
    },
  );

  /** Start an owner that has no boards yet. Acts as the user, so GitHub enforces who may create projects. */
  app.post<{ Params: { owner: string }; Body: { title: string } }>(
    "/api/owners/:owner/projects",
    {
      schema: {
        params: { type: "object", required: ["owner"], properties: { owner: ownerSchema } },
        body: { type: "object", required: ["title"], additionalProperties: false, properties: { title } },
      },
    },
    async (req, reply) => {
      const project = await (await projects(req.githubId)).createProject(req.params.owner, req.body.title);
      return reply.code(201).send(project);
    },
  );

  app.get<{ Params: { owner: string; number: number } }>(
    "/api/owners/:owner/projects/:number",
    { schema: { params: { type: "object", required: ["owner", "number"], properties: { owner: ownerSchema, number: num } } } },
    async (req) => (await projects(req.githubId)).findProject(req.params.owner, req.params.number),
  );

  /**
   * Org members for assignee suggestions. membersWithRole has no query argument (schema:22072-22086), so the
   * filter runs here over up to 3 pages of 100 (DESIGN.md D17).
   */
  app.get<{ Params: { owner: string }; Querystring: { q: string; first: number } }>(
    "/api/owners/:owner/members",
    {
      schema: {
        params: { type: "object", required: ["owner"], properties: { owner: ownerSchema } },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            q: { type: "string", maxLength: 100, default: "" },
            first: { type: "integer", minimum: 1, maximum: 50, default: 25 },
          },
        },
      },
    },
    async (req) => {
      const all = await (await gateways(req.githubId)).repos.orgMembers(req.params.owner, 300);
      const q = req.query.q.trim().toLowerCase();
      const members = (q ? all.filter((m) => m.login.toLowerCase().includes(q)) : all).slice(0, req.query.first);
      return { members };
    },
  );

  // ---- projects ----

  app.get<{ Params: { id: string }; Querystring: { archived: "exclude" | "include" | "only" } }>(
    "/api/projects/:id",
    {
      schema: {
        params: params("id"),
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { archived: { type: "string", enum: ["exclude", "include", "only"], default: "exclude" } },
        },
      },
    },
    async (req) => (await projects(req.githubId)).getProject(req.params.id, req.query.archived),
  );

  app.patch<{ Params: { id: string }; Body: { title?: string; shortDescription?: string; readme?: string; closed?: boolean } }>(
    "/api/projects/:id",
    {
      schema: {
        params: params("id"),
        body: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          properties: {
            title,
            shortDescription: { type: "string", maxLength: 1024 },
            readme: { type: "string", maxLength: 65536 },
            closed: { type: "boolean" },
          },
        },
      },
    },
    async (req, reply) => {
      if (emptyBody(req.body)) return badRequest(reply, "Send at least one of title, shortDescription, readme or closed");
      const { title: t, shortDescription, readme, closed } = req.body;
      await (await projects(req.githubId)).updateProject(req.params.id, { title: t, shortDescription, readme, closed });
      return reply.code(204).send();
    },
  );

  // ---- items ----

  app.post<{ Params: { id: string }; Body: { title: string; body?: string; visibilityConfirm?: "PUBLIC" } }>(
    "/api/projects/:id/drafts",
    {
      schema: {
        params: params("id"),
        body: { type: "object", required: ["title"], additionalProperties: false, properties: { title, body: bodySchema, visibilityConfirm } },
      },
    },
    async (req, reply) => {
      const gw = await projects(req.githubId);
      await requirePublicProjectConfirm(gw, req.params.id, req.body.visibilityConfirm);
      const item = await gw.createDraft(req.params.id, req.body.title, req.body.body ?? "");
      return reply.code(201).send(item);
    },
  );

  /** Adds an existing issue or pull request by its content node id. */
  app.post<{ Params: { id: string }; Body: { contentId: string } }>(
    "/api/projects/:id/items",
    {
      schema: {
        params: params("id"),
        body: { type: "object", required: ["contentId"], additionalProperties: false, properties: { contentId: node } },
      },
    },
    async (req, reply) => {
      const item = await (await projects(req.githubId)).addItem(req.params.id, req.body.contentId);
      return reply.code(201).send(item);
    },
  );

  app.patch<{ Params: { id: string; itemId: string }; Body: { title?: string; body?: string; visibilityConfirm?: "PUBLIC" } }>(
    "/api/projects/:id/items/:itemId/draft",
    {
      schema: {
        params: params("id", "itemId"),
        body: { type: "object", minProperties: 1, additionalProperties: false, properties: { title, body: bodySchema, visibilityConfirm } },
      },
    },
    async (req, reply) => {
      if (emptyBody({ title: req.body?.title, body: req.body?.body })) return badRequest(reply, "Send a title, a body, or both");
      const gw = await forItem(req.githubId, req.params.id, req.params.itemId);
      await requirePublicProjectConfirm(gw, req.params.id, req.body.visibilityConfirm);
      await gw.updateDraft(req.params.itemId, { title: req.body.title, body: req.body.body });
      return reply.code(204).send();
    },
  );

  /** Replaces the assignees, but only when GitHub still has the list the caller saw (409 otherwise). */
  app.put<{ Params: { id: string; itemId: string }; Body: { assigneeIds: string[]; expectedAssigneeIds: string[]; visibilityConfirm?: "PUBLIC" } }>(
    "/api/projects/:id/items/:itemId/assignees",
    {
      schema: {
        params: params("id", "itemId"),
        body: {
          type: "object",
          required: ["assigneeIds", "expectedAssigneeIds"],
          additionalProperties: false,
          properties: {
            assigneeIds: { type: "array", maxItems: 10, uniqueItems: true, items: node },
            expectedAssigneeIds: { type: "array", maxItems: 10, uniqueItems: true, items: node },
            visibilityConfirm,
          },
        },
      },
    },
    async (req, reply) => {
      const gw = await forPublicContentWrite(req.githubId, req.params.id, req.params.itemId, req.body.visibilityConfirm);
      await gw.setAssignees(req.params.itemId, req.body.assigneeIds, req.body.expectedAssigneeIds);
      return reply.code(204).send();
    },
  );

  /** Add the signed-in user to an item's assignees (the draft or issue behind it). */
  app.post<{ Params: { id: string; itemId: string }; Body: { visibilityConfirm?: "PUBLIC" } | undefined }>(
    "/api/projects/:id/items/:itemId/assign-me",
    {
      schema: {
        params: params("id", "itemId"),
        body: { type: "object", additionalProperties: false, properties: { visibilityConfirm } },
      },
    },
    async (req, reply) => {
      const gw = await forPublicContentWrite(req.githubId, req.params.id, req.params.itemId, req.body?.visibilityConfirm);
      await gw.assignToMe(req.params.itemId);
      return reply.code(204).send();
    },
  );

  /**
   * Promote a draft into an issue in `repo`. The draft's title and body become an issue, so a PUBLIC
   * repository needs visibilityConfirm (D37). Visibility is read as the caller, never trusted from the client.
   */
  app.post<{ Params: { id: string; itemId: string }; Body: { repo: string; visibilityConfirm?: "PUBLIC" } }>(
    "/api/projects/:id/items/:itemId/promote",
    {
      schema: {
        params: params("id", "itemId"),
        body: {
          type: "object",
          required: ["repo"],
          additionalProperties: false,
          properties: {
            repo: { type: "string", pattern: "^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$" },
            visibilityConfirm: { type: "string", enum: ["PUBLIC"] },
          },
        },
      },
    },
    async (req, reply) => {
      const [repoOwner, repoName] = req.body.repo.split("/") as [string, string];
      if (repoName === "." || repoName === "..") return badRequest(reply, "Not a repository name");
      const gws = await gateways(req.githubId);
      await assertItemInProject(gws.projects, req.params.id, req.params.itemId);
      const repo = await gws.repos.getRepo(repoOwner, repoName);
      if (repo.visibility === "PUBLIC" && req.body.visibilityConfirm !== "PUBLIC") {
        return reply.code(422).send({
          error: `${repo.nameWithOwner} is public. Confirm that the draft's title and body may be published.`,
        });
      }
      const item = await gws.projects.promoteDraft(req.params.itemId, repo.nameWithOwner);
      return reply.code(201).send(item);
    },
  );

  app.put<{ Params: { id: string; itemId: string }; Body: { fieldId: string; optionId: string } }>(
    "/api/projects/:id/items/:itemId/status",
    {
      schema: {
        params: params("id", "itemId"),
        body: { type: "object", required: ["fieldId", "optionId"], additionalProperties: false, properties: { fieldId: node, optionId: node } },
      },
    },
    async (req, reply) => {
      const gw = await forItem(req.githubId, req.params.id, req.params.itemId);
      await gw.setStatus(req.params.id, req.params.itemId, req.body.fieldId, req.body.optionId);
      return reply.code(204).send();
    },
  );

  /** Set one custom field. The body carries exactly one ProjectV2FieldValue key. */
  app.put<{ Params: { id: string; itemId: string; fieldId: string }; Body: { value: FieldValueInput } }>(
    "/api/projects/:id/items/:itemId/fields/:fieldId",
    {
      schema: {
        params: params("id", "itemId", "fieldId"),
        body: { type: "object", required: ["value"], additionalProperties: false, properties: { value: fieldValueSchema } },
      },
    },
    async (req, reply) => {
      // An unknown-only value arrives here empty after Fastify strips it. Refuse it as a client error.
      if (Object.keys(req.body.value).length !== 1) return badRequest(reply, "Send exactly one field value");
      const gw = await forItem(req.githubId, req.params.id, req.params.itemId);
      await gw.setFieldValue(req.params.id, req.params.itemId, req.params.fieldId, req.body.value);
      return reply.code(204).send();
    },
  );

  /** Clears one field value, including single-select and iteration values. */
  app.delete<{ Params: { id: string; itemId: string; fieldId: string } }>(
    "/api/projects/:id/items/:itemId/fields/:fieldId",
    { schema: { params: params("id", "itemId", "fieldId") } },
    async (req, reply) => {
      const gw = await forItem(req.githubId, req.params.id, req.params.itemId);
      await gw.clearFieldValue(req.params.id, req.params.itemId, req.params.fieldId);
      return reply.code(204).send();
    },
  );

  for (const [action, archived] of [
    ["archive", true],
    ["unarchive", false],
  ] as const) {
    app.post<{ Params: { id: string; itemId: string } }>(
      `/api/projects/:id/items/:itemId/${action}`,
      { schema: { params: params("id", "itemId") } },
      async (req, reply) => {
        const gw = await forItem(req.githubId, req.params.id, req.params.itemId);
        await gw.setArchived(req.params.id, req.params.itemId, archived);
        return reply.code(204).send();
      },
    );
  }

  /** Removes the item from the project. The issue or pull request itself stays. The UI confirms first. */
  app.delete<{ Params: { id: string; itemId: string } }>(
    "/api/projects/:id/items/:itemId",
    { schema: { params: params("id", "itemId") } },
    async (req, reply) => {
      const gw = await forItem(req.githubId, req.params.id, req.params.itemId);
      await gw.deleteItem(req.params.id, req.params.itemId);
      return reply.code(204).send();
    },
  );

  /** Moves the item after afterItemId, or to the top for null. Both items must be in the path project. */
  app.put<{ Params: { id: string; itemId: string }; Body: { afterItemId: string | null } }>(
    "/api/projects/:id/items/:itemId/position",
    {
      schema: {
        params: params("id", "itemId"),
        body: {
          type: "object",
          required: ["afterItemId"],
          additionalProperties: false,
          properties: { afterItemId: { anyOf: [node, { type: "null" }] } },
        },
      },
    },
    async (req, reply) => {
      const { afterItemId } = req.body;
      if (afterItemId === req.params.itemId) return badRequest(reply, "An item cannot move after itself");
      const gw = await forItem(req.githubId, req.params.id, req.params.itemId);
      if (afterItemId !== null) await assertItemInProject(gw, req.params.id, afterItemId);
      await gw.moveItem(req.params.id, req.params.itemId, afterItemId);
      return reply.code(204).send();
    },
  );

  // ---- fields ----

  app.post<{ Params: { id: string }; Body: NewFieldBody }>(
    "/api/projects/:id/fields",
    { schema: { params: params("id"), body: newFieldSchema } },
    async (req, reply) => {
      const input = toNewField(req.body);
      if (typeof input === "string") return badRequest(reply, input);
      const field = await (await projects(req.githubId)).createField(req.params.id, input);
      return reply.code(201).send(field);
    },
  );

  /** Rename only (D21). Built-in fields are refused by the gateway (400). */
  app.patch<{ Params: { id: string; fieldId: string }; Body: { name: string } }>(
    "/api/projects/:id/fields/:fieldId",
    {
      schema: {
        params: params("id", "fieldId"),
        body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: fieldName } },
      },
    },
    async (req, reply) => {
      const { gw, missing } = await forField(req.githubId, req.params.id, req.params.fieldId);
      if (missing) return reply.code(404).send({ error: "Field not found in this project" });
      await gw.renameField(req.params.fieldId, req.body.name);
      return reply.code(204).send();
    },
  );

  // ---- field options and iterations (D21, D47) ----

  /** The field as the editors need it: option colours and descriptions, and every iteration with completed ones. */
  app.get<{ Params: { id: string; fieldId: string } }>(
    "/api/projects/:id/fields/:fieldId/edit",
    { schema: { params: params("id", "fieldId") } },
    async (req) => (await projects(req.githubId)).getFieldForEdit(req.params.id, req.params.fieldId),
  );

  /**
   * Replaces a select field's options (D21). Options keep their ids, so item values stay. An option left out is removed,
   * which clears it on every item, so the body must name it in removeOptionIds (400 otherwise). 409 when the options
   * changed on GitHub since expectedOptionIds was read.
   */
  app.put<{ Params: { id: string; fieldId: string }; Body: { options: OptionEdit[]; expectedOptionIds: string[]; removeOptionIds: string[] } }>(
    "/api/projects/:id/fields/:fieldId/options",
    {
      schema: {
        params: params("id", "fieldId"),
        body: {
          type: "object",
          required: ["options", "expectedOptionIds", "removeOptionIds"],
          additionalProperties: false,
          properties: {
            options: {
              type: "array",
              minItems: 1,
              maxItems: MAX_FIELD_OPTIONS,
              items: {
                type: "object",
                required: ["name", "color"],
                additionalProperties: false,
                properties: { id: optionId, name: fieldName, color: { type: "string", enum: OPTION_COLORS }, description: { type: "string", maxLength: 100 } },
              },
            },
            expectedOptionIds: { type: "array", maxItems: 200, items: optionId },
            removeOptionIds: { type: "array", maxItems: 200, items: optionId },
          },
        },
      },
    },
    async (req) => (await projects(req.githubId)).updateFieldOptions(req.params.id, req.params.fieldId, req.body),
  );

  /**
   * Replaces the iterations that are not completed (D47): edit, add and remove. Completed iterations are kept as they are.
   * Removal needs removeIterationIds, and 409 answers a stale expectedIterationIds, as for options.
   */
  app.put<{ Params: { id: string; fieldId: string }; Body: { iterations: IterationEdit[]; expectedIterationIds: string[]; removeIterationIds: string[] } }>(
    "/api/projects/:id/fields/:fieldId/iterations",
    {
      schema: {
        params: params("id", "fieldId"),
        body: {
          type: "object",
          required: ["iterations", "expectedIterationIds", "removeIterationIds"],
          additionalProperties: false,
          properties: {
            iterations: {
              type: "array",
              maxItems: MAX_ACTIVE_ITERATIONS,
              items: {
                type: "object",
                required: ["title", "startDate", "duration"],
                additionalProperties: false,
                properties: {
                  id: optionId,
                  title: { type: "string", minLength: 1, maxLength: 100, pattern: "\\S" },
                  startDate: ymd,
                  duration: { type: "integer", minimum: 1, maximum: MAX_ITERATION_DAYS },
                },
              },
            },
            expectedIterationIds: { type: "array", maxItems: 500, items: optionId },
            removeIterationIds: { type: "array", maxItems: 500, items: optionId },
          },
        },
      },
    },
    async (req) => (await projects(req.githubId)).updateFieldIterations(req.params.id, req.params.fieldId, req.body),
  );

  /** Deletes a custom field and every value in it. The UI requires a typed confirmation. */
  app.delete<{ Params: { id: string; fieldId: string } }>(
    "/api/projects/:id/fields/:fieldId",
    { schema: { params: params("id", "fieldId") } },
    async (req, reply) => {
      const { gw, missing } = await forField(req.githubId, req.params.id, req.params.fieldId);
      if (missing) return reply.code(404).send({ error: "Field not found in this project" });
      await gw.deleteField(req.params.fieldId);
      return reply.code(204).send();
    },
  );
}
