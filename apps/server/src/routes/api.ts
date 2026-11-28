import { NotFoundError } from "@open-project/core";
import type { Store } from "@open-project/store";
import type { FastifyInstance } from "fastify";
import type { LiveFeed } from "../live-feed";
import type { GitHubPort } from "../ports";
import { requireUser } from "./auth";

export interface ApiOptions {
  store: Store;
  github: GitHubPort;
  feed: LiveFeed;
}

const str = { type: "string", minLength: 1 } as const;

/**
 * JSON API for the web app. Every handler acts as the signed-in user, so GitHub decides
 * what they may read and write. Mutations only accept application/json, which together with
 * SameSite=Lax cookies keeps cross-site form posts out.
 */
export async function apiRoutes(app: FastifyInstance, opts: ApiOptions) {
  app.addHook("preHandler", requireUser);
  const gw = (githubId: number | null) => opts.github.gatewayForUser(githubId!);

  app.get("/api/me", async (req) => {
    const user = await opts.store.getUser(req.githubId!);
    return { githubId: req.githubId, login: user?.login ?? null };
  });

  app.get<{ Params: { owner: string } }>("/api/owners/:owner/projects", async (req) => {
    const [projects, installationId] = await Promise.all([
      (await gw(req.githubId)).listProjects(req.params.owner),
      opts.github.installationIdForOwner(req.params.owner),
    ]);
    return { projects, installed: installationId !== null };
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id", async (req) => (await gw(req.githubId)).getProject(req.params.id));

  app.post<{ Params: { id: string }; Body: { title: string; body?: string } }>(
    "/api/projects/:id/drafts",
    { schema: { body: { type: "object", required: ["title"], properties: { title: str, body: { type: "string" } } } } },
    async (req, reply) => {
      const item = await (await gw(req.githubId)).createDraft(req.params.id, req.body.title, req.body.body ?? "");
      return reply.code(201).send(item);
    },
  );

  app.post<{ Params: { id: string; itemId: string }; Body: { repo: string } }>(
    "/api/projects/:id/items/:itemId/promote",
    { schema: { body: { type: "object", required: ["repo"], properties: { repo: { type: "string", pattern: "^[\\w.-]+/[\\w.-]+$" } } } } },
    async (req) => (await gw(req.githubId)).promoteDraft(req.params.itemId, req.body.repo),
  );

  app.put<{ Params: { id: string; itemId: string }; Body: { fieldId: string; optionId: string } }>(
    "/api/projects/:id/items/:itemId/status",
    { schema: { body: { type: "object", required: ["fieldId", "optionId"], properties: { fieldId: str, optionId: str } } } },
    async (req, reply) => {
      await (await gw(req.githubId)).setStatus(req.params.id, req.params.itemId, req.body.fieldId, req.body.optionId);
      return reply.code(204).send();
    },
  );

  /** Server-sent events: invalidations for one project the user can read. */
  app.get<{ Querystring: { projectId?: string } }>("/api/events", async (req, reply) => {
    const projectId = req.query.projectId;
    if (!projectId) return reply.code(400).send({ error: "projectId is required" });
    const owner = await (await gw(req.githubId)).getProjectOwner(projectId);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": connected\n\n");
    const unsubscribe = opts.feed.subscribe(projectId, owner, (msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`));
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.raw.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown; errors?: { message: string; type?: string }[] }, _req, reply) => {
    if (err.validation) return reply.code(400).send({ error: err.message });
    if (err instanceof NotFoundError) return reply.code(404).send({ error: err.message });
    if (err.name === "ReauthRequired") return reply.code(401).send({ error: err.message, reauth: true });
    if (err.name === "GraphqlResponseError") {
      const first = err.errors?.[0];
      const forbidden = first?.type === "FORBIDDEN" || /not accessible|permission/i.test(first?.message ?? "");
      return reply.code(forbidden ? 403 : 422).send({ error: first?.message ?? err.message });
    }
    if (/title|owner\/name/.test(err.message)) return reply.code(400).send({ error: err.message });
    app.log.error(err);
    return reply.code(err.statusCode && err.statusCode >= 400 ? err.statusCode : 500).send({ error: "Internal error" });
  });
}
