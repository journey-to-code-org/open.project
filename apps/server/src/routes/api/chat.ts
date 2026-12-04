import type { FastifyInstance } from "fastify";
// Relative import until @open-project/chat is linked into node_modules and listed in this app's package.json
// (Needs from PLAT-OPS). Switch to "@open-project/chat" then; nothing else changes.
import { isTeamsSecurityToken, registeredChat, type ChatChannels } from "@open-project/chat";
import type { ChatPlatform, TeamsEndpoint } from "@open-project/store";
import { fragments, type ApiOptions } from "./shared";

const channelId = { type: "string", pattern: "^[a-f0-9]{64}$" } as const;

/** Sent with 503 when main.ts has not called registerChat (there is no cipher to seal URLs with). */
const NOT_CONFIGURED = { error: "Chat channels are not configured on this server" };

/**
 * Chat channel routes (DESIGN.md 5.9). Each call reads GitHub as the signed-in person (ADR 0003): listing and
 * adding need a readable project; removal needs read and write access (critic 2 item 14). Webhook URLs are
 * sealed before storage and never returned. `opts.chat` overrides the runtime registered by registerChat.
 */
/** A chat link code lives this long (D18). Codes are spent on first use. */
export const CHAT_LINK_TTL_MS = 10 * 60_000;
/** Teams endpoints a person may keep. */
export const MAX_TEAMS_ENDPOINTS = 20;

const endpointParams = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" } } } as const;

export async function chatRoutes(app: FastifyInstance, opts: ApiOptions & { chat?: ChatChannels; cipher?: { seal(s: string): string } | null; publicUrl?: string }) {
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

  // ---- inbound commands: chat accounts and Teams endpoints (D18, ADR 0013) ----

  const publicUrl = (opts.publicUrl ?? "").replace(/\/+$/, "");
  const cipher = () => (opts.cipher === undefined ? (registeredChat()?.cipher ?? null) : opts.cipher);
  const endpointView = (e: TeamsEndpoint) => ({
    id: e.id,
    label: e.label,
    url: `${publicUrl}/chat/teams/${e.id}`,
    hasToken: e.secretSealed !== null,
    createdAt: e.createdAt,
  });

  /** A one-time code the person types in Slack or Teams as "link CODE". Shown once; the store keeps only its hash. */
  app.post("/api/chat/link-code", async (req, reply) => {
    const code = await opts.store.createChatLinkCode(req.githubId!, CHAT_LINK_TTL_MS);
    return reply.code(201).send({ code, expiresInMinutes: CHAT_LINK_TTL_MS / 60_000 });
  });

  /** The Slack and Teams accounts linked to the signed-in person. */
  app.get("/api/chat/identities", async (req) => ({ identities: await opts.store.chatIdentitiesFor(req.githubId!) }));

  /** Unlinks one of the signed-in person's own chat accounts, and clears the channels they pointed at projects there. */
  app.post<{ Body: { platform: ChatPlatform; externalUserId: string } }>(
    "/api/chat/identities/unlink",
    {
      schema: {
        body: {
          type: "object",
          required: ["platform", "externalUserId"],
          additionalProperties: false,
          properties: { platform: { type: "string", enum: ["slack", "teams"] }, externalUserId: { type: "string", minLength: 3, maxLength: 300 } },
        },
      },
    },
    async (req, reply) => {
      const { platform, externalUserId } = req.body;
      if ((await opts.store.githubIdForChatIdentity(platform, externalUserId)) !== req.githubId) {
        return reply.code(404).send({ error: "That chat account is not linked to you" });
      }
      await opts.store.unlinkChatIdentity(platform, externalUserId);
      return reply.code(204).send();
    },
  );

  app.get("/api/chat/teams-endpoints", async (req) => ({ endpoints: (await opts.store.listTeamsEndpoints(req.githubId!)).map(endpointView) }));

  /** A new Teams endpoint: its URL goes into Teams' "Create an outgoing webhook" dialog, which then shows the token. */
  app.post<{ Body: { label: string } }>(
    "/api/chat/teams-endpoints",
    { schema: { body: { type: "object", required: ["label"], additionalProperties: false, properties: { label: { type: "string", minLength: 1, maxLength: 80, pattern: "\\S" } } } } },
    async (req, reply) => {
      if (!cipher()) return reply.code(503).send(NOT_CONFIGURED);
      if ((await opts.store.listTeamsEndpoints(req.githubId!)).length >= MAX_TEAMS_ENDPOINTS) {
        return reply.code(400).send({ error: `You can have at most ${MAX_TEAMS_ENDPOINTS} Teams endpoints` });
      }
      const e = await opts.store.createTeamsEndpoint({ label: req.body.label.trim(), createdBy: req.githubId! });
      return reply.code(201).send(endpointView(e));
    },
  );

  /** The security token Teams showed. Sealed before it is stored, and never returned. */
  app.put<{ Params: { id: string }; Body: { securityToken: string } }>(
    "/api/chat/teams-endpoints/:id/token",
    {
      schema: {
        params: endpointParams,
        body: { type: "object", required: ["securityToken"], additionalProperties: false, properties: { securityToken: { type: "string", minLength: 16, maxLength: 200 } } },
      },
    },
    async (req, reply) => {
      const c = cipher();
      if (!c) return reply.code(503).send(NOT_CONFIGURED);
      const token = req.body.securityToken.trim();
      if (!isTeamsSecurityToken(token)) return reply.code(400).send({ error: "That is not a Teams security token. Copy it from the dialog Teams showed." });
      if (!(await opts.store.setTeamsEndpointSecret(req.githubId!, req.params.id, c.seal(token)))) {
        return reply.code(404).send({ error: "Endpoint not found" });
      }
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: { id: string } }>("/api/chat/teams-endpoints/:id", { schema: { params: endpointParams } }, async (req, reply) => {
    if (!(await opts.store.deleteTeamsEndpoint(req.githubId!, req.params.id))) return reply.code(404).send({ error: "Endpoint not found" });
    return reply.code(204).send();
  });
}
