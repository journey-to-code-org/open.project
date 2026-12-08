import type { TrackerRuntime } from "@open-project/tracker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { UserRateLimiter, RateLimitedError } from "../../ratelimit";
import { requireUser } from "../auth";
import { automationRoutes } from "./automation";
import { columnLimitRoutes } from "./column-limits";
import { pushRoutes } from "./push";
import { setupRoutes, type SetupFeatures } from "./setup";
import type { PushRuntime } from "../../push";
import { calendarRoutes } from "./calendar";
import { chatRoutes } from "./chat";
import { discussionRoutes } from "./discussions";
import { eventRoutes } from "./events";
import { intakeRoutes } from "./intake";
import { issueRoutes } from "./issues";
import { meRoutes } from "./me";
import { planningRoutes } from "./planning";
import { projectRoutes } from "./projects";
import { pullRoutes } from "./pulls";
import { repoRoutes } from "./repos";
import { mapError, type ApiOptions } from "./shared";
import { trackerRoutes } from "./tracker";

export type { ApiOptions } from "./shared";

/** Per-user limits (DESIGN.md 2.5, rule 15): 60 mutations a minute, 120 reads a minute. */
export const MUTATIONS_PER_MINUTE = 60;
export const READS_PER_MINUTE = 120;

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * JSON API for the web app. Every handler acts as the signed-in user, so GitHub decides
 * what they may read and write. Mutations must send application/json (DESIGN.md 5.0, rule 17).
 *
 * Each domain is its own plugin (DESIGN.md 2.6 and 10.5). The order below is the registration order.
 * Hooks and the error handler are set before the plugins load, so every plugin inherits them.
 * Order per request: sign-in (401), content type (415), per-user limit (429), then schema validation (400).
 */
export async function apiRoutes(
  app: FastifyInstance,
  opts: ApiOptions & { tracker?: TrackerRuntime | null; publicUrl: string; push?: PushRuntime | null; features?: SetupFeatures },
) {
  const mutations = new UserRateLimiter({ limitPerMinute: opts.limits?.mutationsPerMinute ?? MUTATIONS_PER_MINUTE });
  const reads = new UserRateLimiter({ limitPerMinute: opts.limits?.readsPerMinute ?? READS_PER_MINUTE });

  // onRequest, not preHandler: sign-in is checked before body parsing and schema validation, so a caller
  // without a session always gets 401 and never learns a route's schema (schema.test.ts checks every route).
  app.addHook("onRequest", requireUser);
  app.addHook("onRequest", async (req: FastifyRequest, _reply: FastifyReply) => {
    if (MUTATING.has(req.method) && !(req.headers["content-type"] ?? "").startsWith("application/json")) {
      throw Object.assign(new Error("Send the request as application/json"), { statusCode: 415 });
    }
    const limiter = MUTATING.has(req.method) ? mutations : reads;
    const id = req.githubId!;
    if (!limiter.take(id)) throw new RateLimitedError(limiter.retryAfterSec(id));
  });

  app.setErrorHandler((err, req, reply) => {
    const mapped = mapError(err);
    if (mapped.log) req.log.error({ err }, "unhandled API error");
    if (mapped.retryAfterSec !== undefined) reply.header("retry-after", String(mapped.retryAfterSec));
    return reply.code(mapped.status).send(mapped.body);
  });

  await app.register(meRoutes, opts);
  await app.register(eventRoutes, opts);
  await app.register(projectRoutes, opts);
  await app.register(planningRoutes, opts);
  await app.register(repoRoutes, opts);
  await app.register(issueRoutes, opts);
  await app.register(intakeRoutes, opts);
  await app.register(pullRoutes, opts);
  await app.register(discussionRoutes, opts);
  await app.register(chatRoutes, opts);
  await app.register(automationRoutes, opts);
  await app.register(columnLimitRoutes, opts);
  await app.register(pushRoutes, opts);
  await app.register(setupRoutes, opts);
  await app.register(trackerRoutes, opts);
  await app.register(calendarRoutes, opts);
}
