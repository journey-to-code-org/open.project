import { checkIntake, GitHubRequestError, GraphQLRequestError, InvalidInputError, NotFoundError, parseIntakeTemplate, type ActingGateways, type IntakeTemplate } from "@open-project/core";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { actingFor, assertVisibilityConfirmed, repoParams, visibilityConfirm, type RepoPathParams } from "./repos";
import type { ApiOptions } from "./shared";

/**
 * Intake form routes. A repository's GitHub issue forms (the YAML files in .github/ISSUE_TEMPLATE) are listed for
 * the signed-in person, and submitting one creates an ordinary issue as that person (ADR 0003). Nothing is stored
 * (ADR 0001).
 */

/** A form as the Requests tab reads it. */
export type IntakeTemplateView = Pick<IntakeTemplate, "slug" | "name" | "description" | "titlePrefix" | "fields">;

/** The answer a create gives: what the 201 carries. */
interface IntakeResult {
  number: number;
  url: string;
  skipped: { labels: string[]; projects: string[] };
  /** True when no issue was created because an earlier attempt with this request id already made it. */
  recovered?: boolean;
}

/**
 * The marker a request leaves in the issue it creates: an HTML comment, hidden when GitHub renders the issue. It holds a
 * hash of the person, the repository and the request id, never the request id itself, so it reveals nothing and cannot
 * be guessed from another request. A resend finds the issue by this marker, even after a restart or a lost answer.
 */
export function intakeMarker(githubId: number, repoId: string, requestId: string): string {
  const digest = createHash("sha256").update(`open-project-intake:${githubId}:${repoId}:${requestId}`).digest("hex").slice(0, 32);
  return `<!-- open-project-request ${digest} -->`;
}

/** One create, remembered by its request id until it is 24 hours old. */
interface RememberedCreate {
  fingerprint: string;
  outcome: Promise<IntakeResult>;
  expires: number;
}

/** A request id is remembered for a day, the most recent 5000 at a time. A retry after a dropped connection comes well inside that. */
const REQUEST_ID_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_ID_MAX = 5000;

type ParsedForm = { ok: true; template: IntakeTemplate } | { ok: false; reason: string };

/** Parses one form file. A file that does not parse gives core's fixed reason, which never repeats its YAML. */
function parseForm(slug: string, text: string): ParsedForm {
  try {
    return { ok: true, template: parseIntakeTemplate(slug, text) };
  } catch (err) {
    if (err instanceof InvalidInputError) return { ok: false, reason: err.message };
    throw err;
  }
}

/**
 * A board the client cannot read: it is missing, or GitHub will not show it to this person. The acting gateways turn a
 * GraphQL FORBIDDEN into a 403 before the route sees it, so both shapes count.
 */
function isNotReadable(err: unknown): boolean {
  if (err instanceof NotFoundError) return true;
  if (err instanceof GitHubRequestError) return err.status === 403;
  return err instanceof GraphQLRequestError && (err.type === "NOT_FOUND" || err.type === "FORBIDDEN");
}

/**
 * A board reference "owner/number" (as in the project URL), resolved to its node id. A board the client cannot read is
 * null, so it is reported and the issue is still created. Any other failure (GitHub unavailable, rate limited, a sign-in
 * that has expired) is raised, so the request fails whole and no issue is created without the board by accident.
 */
async function resolveBoard(projects: ActingGateways["projects"], ref: string): Promise<string | null> {
  const match = /^([^/]+)\/(\d+)$/.exec(ref);
  if (!match) return null;
  try {
    return await projects.findProjectId(match[1] ?? "", Number(match[2]));
  } catch (err) {
    if (isNotReadable(err)) return null;
    throw err;
  }
}

/** The reason for a file whose name an earlier file already uses. Only the first file with a name can be reached. */
const SAME_NAME =
  "Another form has the same file name apart from its extension, so this one cannot be used. Remove one of the two files.";

const formParams = {
  ...repoParams,
  required: ["owner", "repo", "slug"],
  properties: { ...repoParams.properties, slug: { type: "string", minLength: 1, maxLength: 200 } },
} as const;

/**
 * Fastify strips unknown keys (removeAdditional), so additionalProperties alone would not refuse one. Ajv evaluates
 * propertyNames before additionalProperties, so propertyNames sees an unknown key first and the schema refuses it.
 */
const submitBody = {
  type: "object",
  additionalProperties: false,
  propertyNames: { enum: ["title", "answers", "visibilityConfirm", "requestId"] },
  required: ["title", "answers"],
  properties: {
    // checkIntake reports an empty or long title by field, so the schema accepts any string here.
    title: { type: "string" },
    answers: { type: "object" },
    visibilityConfirm,
    // The client's id for one request, kept until its outcome is known. The server creates at most one issue per id.
    requestId: { type: "string", minLength: 8, maxLength: 64, pattern: "^[A-Za-z0-9-]+$" },
  },
} as const;

/**
 * A stable JSON form of a request's content: object keys sorted, strings trimmed, arrays kept in the order given. Two posts
 * with the same content give the same text, whatever order their keys arrived in.
 */
function canonical(value: unknown): unknown {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    // fromEntries defines each key as an own property, so a key such as "__proto__" stays part of the text.
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key])]));
  }
  return value;
}

export async function intakeRoutes(app: FastifyInstance, opts: ApiOptions) {
  const gw = (githubId: number | null) => actingFor(opts, githubId);

  // Creates remembered by request id. Kept in this plugin, so each app has its own; no other store is used.
  const remembered = new Map<string, RememberedCreate>();
  const pruneRemembered = (now: number): void => {
    for (const [key, entry] of remembered) if (entry.expires <= now) remembered.delete(key);
  };
  const remember = (key: string, entry: RememberedCreate): void => {
    remembered.set(key, entry);
    // Over the cap, the oldest (first inserted) goes. The entry just added is last, so it is kept.
    for (const oldest of remembered.keys()) {
      if (remembered.size <= REQUEST_ID_MAX) break;
      remembered.delete(oldest);
    }
  };

  app.get<{ Params: RepoPathParams }>("/api/repos/:owner/:repo/intake", { schema: { params: repoParams } }, async (req) => {
    const g = await gw(req.githubId);
    // getRepo is the readability check: a repository the person cannot read is a 404 (NotFoundError).
    await g.repos.getRepo(req.params.owner, req.params.repo);
    const files = await g.repos.readIntakeTemplates(req.params.owner, req.params.repo);
    const templates: IntakeTemplateView[] = [];
    const skipped: { slug: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      // POST reaches the first file with a name, so a later file that repeats it is listed as skipped.
      if (seen.has(file.slug)) {
        skipped.push({ slug: file.slug, reason: SAME_NAME });
        continue;
      }
      seen.add(file.slug);
      const parsed = parseForm(file.slug, file.text);
      if (parsed.ok) {
        const { slug, name, description, titlePrefix, fields } = parsed.template;
        templates.push({ slug, name, description, titlePrefix, fields });
      } else {
        skipped.push({ slug: file.slug, reason: parsed.reason });
      }
    }
    return { templates, skipped };
  });

  app.post<{
    Params: RepoPathParams & { slug: string };
    Body: { title: string; answers: Record<string, unknown>; visibilityConfirm?: "PUBLIC"; requestId?: string };
  }>(
    "/api/repos/:owner/:repo/intake/:slug",
    { schema: { params: formParams, body: submitBody } },
    async (req, reply) => {
      pruneRemembered(Date.now());
      const g = await gw(req.githubId);
      const repo = await g.repos.getRepo(req.params.owner, req.params.repo);
      // A form creates an issue, so a repository with issues turned off is refused first (as POST /issues refuses it).
      if (!repo.hasIssuesEnabled) return reply.code(409).send({ error: "Issues are turned off on this repository" });
      const files = await g.repos.readIntakeTemplates(req.params.owner, req.params.repo);
      const file = files.find((f) => f.slug === req.params.slug);
      const parsed = file ? parseForm(file.slug, file.text) : null;
      if (!parsed || !parsed.ok) return reply.code(404).send({ error: "Unknown request form" });
      const { template } = parsed;

      const check = checkIntake(template, { title: req.body.title, answers: req.body.answers });
      if (!check.ok) return reply.code(400).send({ error: "Check the highlighted fields.", errors: check.errors });
      assertVisibilityConfirmed(repo, req.body.visibilityConfirm);

      const { requestId } = req.body;
      // A request id marks the issue (intakeMarker), and the person's issues are searched for that marker before a create
      // and after a create that fails, so a resend after a lost answer finds the issue instead of making a second one.
      const marker = requestId === undefined ? null : intakeMarker(req.githubId!, repo.id, requestId);
      const login = marker ? ((await opts.store.getUser(req.githubId!))?.login ?? null) : null;
      const findEarlier = async (): Promise<IntakeResult | null> => {
        if (!marker || !login) return null;
        const since = new Date(Date.now() - REQUEST_ID_TTL_MS).toISOString();
        const found = await g.issues.findCreatedWithMarker(req.params.owner, req.params.repo, login, since, marker);
        return found ? { number: found.number, url: found.url, skipped: { labels: [], projects: [] }, recovered: true } : null;
      };

      // The creation, as the signed-in person (ADR 0003). No installation token writes it.
      const create = async (): Promise<IntakeResult> => {
        const earlier = await findEarlier();
        if (earlier) return earlier;

        // Labels: each distinct label the form names is looked up by its exact name. One that exists is applied; one that
        // does not is reported, never created.
        const labelIds: string[] = [];
        const skippedLabels: string[] = [];
        for (const name of new Set(template.labels)) {
          const id = await g.repos.findLabelId(req.params.owner, req.params.repo, name);
          if (id) labelIds.push(id);
          else skippedLabels.push(name);
        }

        // Boards: a board that cannot be read is reported, never created.
        const projectV2Ids: string[] = [];
        const skippedProjects: string[] = [];
        for (const ref of new Set(template.projects)) {
          const id = await resolveBoard(g.projects, ref);
          if (id) projectV2Ids.push(id);
          else skippedProjects.push(ref);
        }

        let issue;
        try {
          issue = await g.issues.create(repo.id, {
            title: check.title,
            body: marker ? `${check.body}\n\n${marker}` : check.body,
            ...(labelIds.length > 0 ? { labelIds } : {}),
            ...(projectV2Ids.length > 0 ? { projectV2Ids } : {}),
          });
        } catch (err) {
          // GitHub may have made the issue and lost the answer (a timeout, a 502). If the marker is there, that is the answer.
          const found = await findEarlier().catch(() => null);
          if (found) return found;
          throw err;
        }
        return { number: issue.number, url: issue.url, skipped: { labels: skippedLabels, projects: skippedProjects } };
      };

      if (requestId === undefined) return reply.code(201).send(await create());

      // One request id makes at most one issue. The key includes the signed-in person, so one person's id means nothing to
      // another, and the repository's node id, so a differently cased URL is the same repository. The checks above ran first,
      // so a refused request stores nothing. The fingerprint is the request itself (the form, the trimmed title and the answers),
      // not the issue rendered from the form, so a label or title prefix edited between two attempts does not make a retry a 409.
      const key = `${req.githubId}:${repo.id}:${requestId}`;
      const fingerprint = JSON.stringify([req.params.slug, req.body.title.trim(), canonical(req.body.answers)]);
      const known = remembered.get(key);
      if (known) {
        if (known.fingerprint !== fingerprint) {
          return reply.code(409).send({ error: "This request id was already used for a different request." });
        }
        // A retry: it gets the first answer, whether the create has finished or is still running.
        return reply.code(201).send(await known.outcome);
      }
      // The create starts and is stored in the same step, so a second post with this id finds it, never a gap.
      const outcome = create();
      remember(key, { fingerprint, outcome, expires: Date.now() + REQUEST_ID_TTL_MS });
      // A create that fails is forgotten, so the same id can try again.
      outcome.catch(() => {
        if (remembered.get(key)?.outcome === outcome) remembered.delete(key);
      });
      return reply.code(201).send(await outcome);
    },
  );
}
