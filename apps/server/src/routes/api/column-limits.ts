import type { ActingGateways } from "@open-project/core";
import type { FastifyInstance } from "fastify";
import { fragments, type ApiOptions } from "./shared";

const { node } = fragments;
/** Option ids are short strings (ProjectV2SingleSelectFieldOption.id is a String, not an ID). */
const optionId = { type: "string", minLength: 1, maxLength: 100 } as const;

/**
 * Work-in-progress limits on board columns (migration 013). GitHub Projects has no such setting, so open.project
 * keeps it, ids only. Reading needs read access to the project and setting needs write access, both asked of GitHub
 * as the signed-in person each time (ADR 0003). A limit is for one option of a single-select field; 0 removes it.
 */
export async function columnLimitRoutes(app: FastifyInstance, opts: ApiOptions) {
  const gateways = (githubId: number | null): Promise<ActingGateways> => opts.github.forUser(githubId!);

  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/column-limits",
    { schema: { params: { type: "object", required: ["id"], properties: { id: node } } } },
    async (req) => {
      const gw = await gateways(req.githubId);
      await gw.projects.getProjectOwner(req.params.id); // read check: 404 when the caller cannot read it
      const limits = await opts.store.columnLimits(req.params.id);
      return { limits: limits.map(({ fieldId, optionId: option, limit }) => ({ fieldId, optionId: option, limit })) };
    },
  );

  app.put<{ Params: { id: string }; Body: { fieldId: string; optionId: string; limit: number } }>(
    "/api/projects/:id/column-limits",
    {
      schema: {
        params: { type: "object", required: ["id"], properties: { id: node } },
        body: {
          type: "object",
          required: ["fieldId", "optionId", "limit"],
          additionalProperties: false,
          // 0 removes the limit. (Not null: the app's type coercion would turn 0, "" or false into null.)
          properties: { fieldId: node, optionId, limit: { type: "integer", minimum: 0, maximum: 999 } },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const gw = await gateways(req.githubId);
      await gw.projects.getProjectOwner(id); // 404 when the caller cannot read it
      // ProjectV2.viewerCanUpdate (schema:25451): GitHub's answer to whether the caller can change the project.
      if (!(await gw.projects.viewerCanUpdate(id))) return reply.code(403).send({ error: "You need write access to this project to set column limits" });
      const field = (await gw.projects.getProjectFields(id)).find((f) => f.id === req.body.fieldId);
      if (!field || field.dataType !== "SINGLE_SELECT") return reply.code(400).send({ error: "Column limits are for a single-select field of this project" });
      if (!(field.options ?? []).some((o) => o.id === req.body.optionId)) return reply.code(400).send({ error: "That option is not in the field" });
      await opts.store.setColumnLimit({ projectNodeId: id, fieldId: field.id, optionId: req.body.optionId, limit: req.body.limit === 0 ? null : req.body.limit, setBy: req.githubId! });
      return reply.code(204).send();
    },
  );
}
