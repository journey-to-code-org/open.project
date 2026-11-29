// Tracker links and accounts for the web app (ADR 0012). Each call acts as the signed-in person (ADR 0003): a
// project's links need a project that person can read, and only the person who created a link may remove it.
import type { TrackerLink } from "@open-project/store";
import type { TrackerRuntime } from "@open-project/tracker";
import type { FastifyInstance } from "fastify";
import { fragments, type ApiOptions } from "./shared";

/** A link as the web app may show it: the ticket's key and URL, never its title or body, and no other person's ids. */
export interface TrackerLinkView {
  id: string;
  provider: TrackerLink["provider"];
  externalKey: string;
  externalUrl: string;
  githubKind: TrackerLink["githubKind"];
  repository: string | null;
  syncStatus: boolean;
  createdAt: number;
  /** True when the signed-in person created the link, and so may remove it. */
  canRemove: boolean;
}

/** Link ids are SHA-256 hex (ADR 0012), so anything else is a malformed request. */
const linkId = { type: "string", pattern: "^[a-f0-9]{64}$" } as const;

/**
 * Tracker routes for the web app. Links come from the store, after the project check that GitHub makes as the
 * person; the account list and unlinking go through the tracker runtime, which owns the account rows.
 */
export async function trackerRoutes(app: FastifyInstance, opts: ApiOptions & { tracker?: TrackerRuntime | null }) {
  const tracker = opts.tracker ?? null;

  app.get<{ Params: { owner: string; number: number } }>(
    "/api/projects/:owner/:number/tracker-links",
    { schema: { params: { type: "object", required: ["owner", "number"], properties: { owner: fragments.owner, number: fragments.num } } } },
    async (req) => {
      const githubId = req.githubId!;
      // findProject throws NotFoundError (404) when this person cannot read the project.
      const project = await (await opts.github.forUser(githubId)).projects.findProject(req.params.owner, req.params.number);
      const links = await opts.store.trackerLinksForProject(project.id);
      return { links: links.map((link) => toView(link, githubId)) };
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/tracker-links/:id",
    { schema: { params: { type: "object", required: ["id"], properties: { id: linkId } } } },
    async (req, reply) => {
      const githubId = req.githubId!;
      const link = await opts.store.getTrackerLink(req.params.id);
      // A link someone else created reads as missing, so the id reveals nothing about it.
      if (!link || link.createdBy !== githubId) return reply.code(404).send({ error: "Tracker link not found" });
      await opts.store.deleteTrackerLink(req.params.id);
      return reply.code(204).send();
    },
  );

  app.get("/api/tracker/accounts", async (req) => {
    if (!tracker) return { configured: [], accounts: [] };
    const accounts = await tracker.accountsFor(req.githubId!);
    return {
      configured: tracker.providers,
      accounts: accounts.map((account) => ({ provider: account.provider, linkedAt: account.linkedAt })),
    };
  });

  app.delete<{ Params: { provider: string } }>(
    "/api/tracker/accounts/:provider",
    { schema: { params: { type: "object", required: ["provider"], properties: { provider: { type: "string" } } } } },
    async (req, reply) => {
      const { provider } = req.params;
      if (provider !== "jira" && provider !== "linear" && provider !== "bridge") return reply.code(400).send({ error: "Unknown tracker" });
      // With no tracker configured no account is listed, so there is nothing to unlink.
      if (tracker) await tracker.unlink(req.githubId!, provider);
      return reply.code(204).send();
    },
  );
}

function toView(link: TrackerLink, githubId: number): TrackerLinkView {
  return {
    id: link.id,
    provider: link.provider,
    externalKey: link.externalKey,
    externalUrl: link.externalUrl,
    githubKind: link.githubKind,
    repository: link.repository,
    syncStatus: link.syncStatus,
    createdAt: link.createdAt,
    canRemove: link.createdBy === githubId,
  };
}
