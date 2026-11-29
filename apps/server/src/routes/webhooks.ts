import { verifyGitHubSignature, type JobEventProcessor } from "@open-project/sync";
import type { FastifyInstance } from "fastify";

export interface WebhookOptions {
  secret: string;
  processor: JobEventProcessor;
}

/**
 * GitHub App webhook receiver (DESIGN.md 2.1, 5.9). The signature is checked on the raw bytes before
 * anything else. The processor writes the delivery and its per-sink jobs in one transaction, then the
 * route answers 202 "queued". No sink runs inside the request, so GitHub's 10-second limit is safe.
 */
export async function webhookRoutes(app: FastifyInstance, opts: WebhookOptions) {
  // Encapsulated: only this plugin sees bodies as raw strings.
  app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 25 * 1024 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  app.post("/webhooks/github", async (req, reply) => {
    const raw = req.body as string;
    const sig = req.headers["x-hub-signature-256"];
    if (!verifyGitHubSignature(opts.secret, raw, typeof sig === "string" ? sig : undefined)) {
      return reply.code(401).send({ error: "bad signature" });
    }
    const event = req.headers["x-github-event"];
    const delivery = req.headers["x-github-delivery"];
    if (typeof event !== "string" || typeof delivery !== "string") return reply.code(400).send({ error: "missing headers" });

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw);
    } catch {
      return reply.code(400).send({ error: "invalid json" });
    }

    const result = await opts.processor.process(event, delivery, payload);
    return reply.code(202).send({ result });
  });
}
