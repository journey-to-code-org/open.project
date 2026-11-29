import type { IntakeResult, TrackerRuntime } from "@open-project/tracker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface TrackerWebhookOptions {
  /** The tracker runtime. Null when no tracker is configured: every tracker webhook then answers 404. */
  tracker: TrackerRuntime | null;
}

/** A ticket event is small; 1 MB is far above any real one (ADR 0012). */
const BODY_LIMIT = 1024 * 1024;
const PROVIDERS = ["jira", "linear"] as const;

/**
 * Jira, Linear and generic bridge webhook receivers (ADR 0012). The body reaches the runtime as the exact bytes it was
 * sent, because the signature covers those bytes. The runtime verifies, parses and queues a Jira or Linear event; this
 * route only maps its answer to a status. Nothing calls GitHub or the tracker inside the request (ADR 0005). The bridge
 * is the exception: its ticket is handled in the request, and its answer comes after the work (B-b).
 */
export async function trackerWebhookRoutes(app: FastifyInstance, opts: TrackerWebhookOptions) {
  // Encapsulated: only these routes see bodies as raw strings, as the GitHub receiver does.
  app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: BODY_LIMIT }, (_req, body, done) => done(null, body));

  for (const provider of PROVIDERS) {
    app.post(`/webhooks/${provider}`, async (req, reply) => {
      const tracker = opts.tracker;
      if (!tracker || !tracker.providers.includes(provider)) return reply.code(404).send({ error: "tracker not configured" });
      return answer(reply, await tracker.receive(provider, lowerHeaders(req), bodyOf(req)));
    });
  }

  // The generic bridge (B-b). The body must be JSON before the runtime sees it, so a body that is not JSON never reaches it.
  app.post("/webhooks/bridge", async (req, reply) => {
    const tracker = opts.tracker;
    if (!tracker || !tracker.providers.includes("bridge")) return reply.code(404).send({ error: "tracker not configured" });
    const raw = bodyOf(req);
    if (!isJson(raw)) return reply.code(400).send({ error: "invalid body" });
    let result: IntakeResult;
    try {
      result = await tracker.receive("bridge", lowerHeaders(req), raw);
    } catch (err) {
      // Only the error's name is logged: its message could carry ticket content.
      req.log.error({ provider: "bridge", error: err instanceof Error ? err.name : "unknown" }, "bridge webhook not processed");
      return reply.code(503).send({ error: "processing failed, send again" });
    }
    return answerBridge(reply, result);
  });
}

/** Fastify already lower-cases header names; repeated headers (arrays) are not used by any provider here. */
function lowerHeaders(req: FastifyRequest): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers[name.toLowerCase()] = value;
  }
  return headers;
}

function bodyOf(req: FastifyRequest): string {
  return typeof req.body === "string" ? req.body : "";
}

function isJson(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

/** The status for one intake answer. "queued", "duplicate" and "ignored" are all accepted (202). */
function answer(reply: FastifyReply, result: IntakeResult) {
  switch (result) {
    case "unauthorized":
      return reply.code(401).send({ error: "bad signature" });
    case "invalid":
      return reply.code(400).send({ error: "invalid json" });
    case "unconfigured":
      return reply.code(404).send({ error: "tracker not configured" });
    default:
      return reply.code(202).send({ result });
  }
}

/**
 * The status for one bridge answer (the protocol). A processed event answers 200 whatever it did, including a policy
 * refusal, which posts its own comment. An event name the bridge does not use is "ignored" and answers the same 200.
 */
function answerBridge(reply: FastifyReply, result: IntakeResult) {
  switch (result) {
    case "unauthorized":
      return reply.code(401).send({ error: "bad signature" });
    case "invalid":
      return reply.code(400).send({ error: "invalid body" });
    case "unconfigured":
      return reply.code(404).send({ error: "tracker not configured" });
    default:
      return reply.code(200).send({ result: "processed" });
  }
}
