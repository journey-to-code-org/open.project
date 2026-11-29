import { NotFoundError } from "@open-project/core";
import type { FastifyInstance } from "fastify";
import { CONTENT_SECURITY_POLICY } from "../../csp";
import type { FeedScope } from "../../live-feed";
import { fragments, type ApiOptions } from "./shared";

const REPO_PATTERN = "^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$";
const PING_MS = 25_000;

/**
 * GET /api/events (DESIGN.md 5.9). Server-sent invalidations for one project or one repository the caller
 * can read. Exactly one of projectId or repo is required. A stream stays open until the client goes away,
 * the caller logs out, or a periodic access re-check fails (live-feed.ts).
 */
export async function eventRoutes(app: FastifyInstance, opts: ApiOptions) {
  app.get<{ Querystring: { projectId?: string; repo?: string } }>(
    "/api/events",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { projectId: fragments.node, repo: { type: "string", pattern: REPO_PATTERN } },
        },
      },
    },
    async (req, reply) => {
      const { projectId, repo } = req.query;
      if ((projectId === undefined) === (repo === undefined)) {
        return reply.code(400).send({ error: "Send exactly one of projectId or repo" });
      }
      const githubId = req.githubId!;
      let scope: FeedScope;
      let owner: string | null = null;
      if (projectId !== undefined) {
        if (!(await opts.github.projectReadable(githubId, projectId))) {
          return reply.code(404).send({ error: "Project not found or not accessible" });
        }
        scope = { kind: "project", projectNodeId: projectId };
        try {
          owner = await (await opts.github.forUser(githubId)).projects.getProjectOwner(projectId);
        } catch (err) {
          req.log.warn({ err: err instanceof Error ? err.name : "Error" }, "events: project owner lookup failed; no status sent");
        }
      } else {
        const [repoOwner, name] = repo!.split("/");
        owner = repoOwner!;
        let repositoryNodeId: string | null = null;
        try {
          const info = await (await opts.github.forUser(githubId)).repos.getRepo(owner!, name!);
          repositoryNodeId = info.id;
        } catch (err) {
          if (!(err instanceof NotFoundError)) throw err;
        }
        if (!repositoryNodeId || !(await opts.github.viewerCanRead(githubId, repositoryNodeId))) {
          return reply.code(404).send({ error: "Repository not found or not accessible" });
        }
        scope = { kind: "repo", repositoryNodeId };
      }

      // Whether the App is installed on the scope's owner. Without an installation no webhook arrives, so
      // the client shows "not installed" instead of "live". Unknown (a failed lookup) sends no status.
      let installed: boolean | null = null;
      if (owner) {
        try {
          installed = (await opts.github.installationIdForOwner(owner)) !== null;
        } catch (err) {
          req.log.warn({ err: err instanceof Error ? err.name : "Error" }, "events: installation lookup failed; no status sent");
        }
      }

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "content-security-policy": CONTENT_SECURITY_POLICY,
        "x-content-type-options": "nosniff",
      });
      res.write(": connected\n\n");
      if (installed !== null) res.write(`event: status\ndata: ${JSON.stringify({ installed })}\n\n`);
      let ping: ReturnType<typeof setInterval> | undefined;
      const unsubscribe = opts.feed.subscribe({
        githubId,
        scope,
        write: (msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`),
        end: () => {
          if (ping) clearInterval(ping);
          res.end();
        },
      });
      ping = setInterval(() => res.write(": ping\n\n"), PING_MS);
      req.raw.on("close", () => {
        if (ping) clearInterval(ping);
        unsubscribe();
      });
    },
  );
}
