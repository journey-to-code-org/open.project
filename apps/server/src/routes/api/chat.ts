import type { FastifyInstance } from "fastify";
// Relative import until @open-project/chat is linked into node_modules and listed in this app's package.json
// (Needs from PLAT-OPS). Switch to "@open-project/chat" then; nothing else changes.
import { registeredChat, type ChatChannels } from "@open-project/chat";
import { fragments, type ApiOptions } from "./shared";

const channelId = { type: "string", pattern: "^[a-f0-9]{64}$" } as const;

/** Sent with 503 when main.ts has not called registerChat (there is no cipher to seal URLs with). */
const NOT_CONFIGURED = { error: "Chat channels are not configured on this server" };

/**
 * Chat channel routes (DESIGN.md 5.9). Each call reads GitHub as the signed-in person (ADR 0003): listing and
 * adding need a readable project; removal needs read and write access (critic 2 item 14). Webhook URLs are
 * sealed before storage and never returned. `opts.chat` overrides the runtime registered by registerChat.
 */
export async function chatRoutes(app: FastifyInstance, opts: ApiOptions & { chat?: ChatChannels }) {
  // The shared error mapping keeps only 4xx statuses from thrown errors, so 503 is sent directly.
  const chat = (): ChatChannels | null => opts.chat ?? registeredChat()?.channels ?? null;

  app.get<{ Querystring: { projectId: string } }>(
    "/api/chat/channels",
    {
      schema: {
        querystring: { type: "object", required: ["projectId"], additionalProperties: false, properties: { projectId: fragments.node } },
      },
    },
    async (req, reply) => {
      const c = chat();
      if (!c) return reply.code(503).send(NOT_CONFIGURED);
      return c.list(req.githubId!, req.query.projectId);
    },
  );

  app.post<{ Body: { platform: "slack" | "teams"; webhookUrl: string; projectId: string } }>(
    "/api/chat/channels",
    {
      schema: {
        body: {
          type: "object",
          required: ["platform", "webhookUrl", "projectId"],
          additionalProperties: false,
          properties: {
            platform: { type: "string", enum: ["slack", "teams"] },
            webhookUrl: { type: "string", minLength: 1, maxLength: 2048 },
            projectId: fragments.node,
          },
        },
      },
    },
    async (req, reply) => {
      const c = chat();
      if (!c) return reply.code(503).send(NOT_CONFIGURED);
      const { platform, webhookUrl, projectId } = req.body;
      // The owner comes from GitHub's answer to the read check inside create (empty means "use GitHub's").
      const created = await c.create(req.githubId!, { platform, webhookUrl, projectNodeId: projectId, owner: "" });
      return reply.code(201).send(created);
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/chat/channels/:id",
    { schema: { params: { type: "object", required: ["id"], properties: { id: channelId } } } },
    async (req, reply) => {
      const c = chat();
      if (!c) return reply.code(503).send(NOT_CONFIGURED);
      await c.remove(req.githubId!, req.params.id);
      return reply.code(204).send();
    },
  );
}
