import type { ActingGateways } from "@open-project/core";
import type { OwnerNotice, Store } from "@open-project/store";
import type { FastifyInstance } from "fastify";
import type { ApiOptions } from "./shared";

/** Only the newest notices get a project name. Each name is one summary read, so the list is capped. */
const RESOLVED_NOTICES = 10;

/** Most notice ids one dismiss request may name. */
const DISMISS_ID_LIMIT = 50;

/**
 * A notice as the web app may show it. The subject id (a channel id) is never sent. The project is its owner and
 * number; the title is not sent, because the web app does not show it.
 */
export interface OwnerNoticeView {
  id: number;
  kind: OwnerNotice["kind"];
  createdAt: number;
  project: { owner: string; number: number } | null;
}

/**
 * The project's owner and number, read as the person with the summary read (not the whole project). Any failure (no
 * access, not found) gives null, so the notice still shows without a project name.
 */
async function readProject(gateways: ActingGateways, projectNodeId: string): Promise<OwnerNoticeView["project"]> {
  try {
    const project = await gateways.projects.getProjectSummary(projectNodeId);
    return { owner: project.owner, number: project.number };
  } catch {
    return null;
  }
}

/**
 * The signed-in person's own state: GET /api/me, and the owner notices written when a channel they linked broke
 * (DESIGN.md 2.4, 3.9). Sign-in is checked by the API's onRequest hook (401 without a session).
 */
export async function meRoutes(app: FastifyInstance, opts: ApiOptions) {
  app.get("/api/me", async (req) => {
    const user = await opts.store.getUser(req.githubId!);
    return { githubId: req.githubId, login: user?.login ?? null };
  });

  app.get("/api/me/notices", async (req) => {
    const githubId = req.githubId!;
    const notices = await opts.store.ownerNoticesFor(githubId);
    // Nothing to show means no GitHub read at all.
    if (notices.length === 0) return { notices: [] };
    const gateways = await opts.github.forUser(githubId);
    // Notices for one project share one read.
    const projects = new Map<string, OwnerNoticeView["project"]>();
    const views: OwnerNoticeView[] = [];
    for (const [index, n] of notices.entries()) {
      let project: OwnerNoticeView["project"] = null;
      if (index < RESOLVED_NOTICES && n.projectNodeId) {
        if (!projects.has(n.projectNodeId)) projects.set(n.projectNodeId, await readProject(gateways, n.projectNodeId));
        project = projects.get(n.projectNodeId) ?? null;
      }
      views.push({ id: n.id, kind: n.kind, createdAt: n.createdAt, project });
    }
    return { notices: views };
  });

  /**
   * Dismisses the person's notices. With ids, only those notices go (a notice the person never saw stays listed), and the
   * pending flag goes on the mapping of each removed notice that this person linked. Without ids, every notice goes and
   * the flag goes on every mapping they linked (R3-me). Titles stay off wherever they were already off.
   */
  app.post("/api/me/notices/dismiss", async (req, reply) => {
    const githubId = req.githubId!;
    const ids = dismissIds(req.body);
    if (ids === null) return reply.code(400).send({ error: "Send the notice ids as numbers" });

    if (ids === undefined) {
      // The notices go first, so a notice written while the flags are being cleared is not deleted with the old ones (R5-dismiss).
      await opts.store.dismissOwnerNotices(githubId);
      for (const mapping of await opts.store.listAllMappings()) {
        if (mapping.linkedBy === githubId) await clearNoticeFlag(opts.store, mapping.kind, mapping.id);
      }
      return reply.code(204).send();
    }

    // An empty list names no notice, so nothing is asked of the store. Only a request without ids dismisses every notice.
    const removed = ids.length > 0 ? await opts.store.dismissOwnerNotices(githubId, ids) : [];
    if (removed.length > 0) {
      const mappings = await opts.store.listAllMappings();
      for (const notice of removed) {
        const kind = mappingKindOf(notice.kind);
        const mapping = mappings.find((m) => m.kind === kind && m.id === notice.subjectId);
        // A mapping that someone else linked is not this person's to change, and a missing one has nothing to change.
        if (mapping && mapping.linkedBy === githubId) await clearNoticeFlag(opts.store, kind, notice.subjectId);
      }
    }
    return reply.code(204).send();
  });
}

/** The kind of mapping a notice is about: a chat notice names a chat mapping, and every other notice a Discord channel. */
function mappingKindOf(kind: OwnerNotice["kind"]): "discord" | "chat" {
  return kind === "chat-titles-off" ? "chat" : "discord";
}

/**
 * Clears one mapping's pending notice flag and nothing else. The single-column write leaves the titles and the failure count
 * as they are, even if they change while this runs (R5-dismiss). A mapping without the flag is left alone.
 */
async function clearNoticeFlag(store: Store, kind: "discord" | "chat", id: string): Promise<void> {
  const flags = await store.getChannelFlags(kind, id);
  if (!flags?.ownerNoticePending) return;
  await store.setChannelOwnerNoticePending(kind, id, false);
}

/**
 * The ids a dismiss request names. Undefined when it names none (no body, or an object without ids), so every notice goes.
 * Null when the body is anything else: a list of at most 50 integers is the only other valid form.
 */
function dismissIds(body: unknown): number[] | undefined | null {
  if (body === undefined) return undefined;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const ids = (body as { ids?: unknown }).ids;
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids) || ids.length > DISMISS_ID_LIMIT) return null;
  return ids.every((id) => Number.isSafeInteger(id)) ? (ids as number[]) : null;
}
