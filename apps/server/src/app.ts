import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import type { Store } from "@open-project/store";
import type { EventProcessor } from "@open-project/sync";
import Fastify from "fastify";
import type { LiveFeed } from "./live-feed";
import type { GitHubPort } from "./ports";
import { apiRoutes } from "./routes/api";
import { authRoutes, sessionHook } from "./routes/auth";
import { webhookRoutes } from "./routes/webhooks";

export interface AppDeps {
  store: Store;
  github: GitHubPort;
  processor: EventProcessor;
  feed: LiveFeed;
  sessionSecret: string;
  webhookSecret: string;
  webUrl: string;
  publicUrl: string;
  logger?: boolean;
}

export async function buildApp(deps: AppDeps) {
  const app = Fastify({ logger: deps.logger ?? false, trustProxy: true });
  await app.register(cookie, { secret: deps.sessionSecret });
  app.decorateRequest("githubId", null);
  app.addHook("onRequest", sessionHook(deps.store));

  app.get("/healthz", async () => ({ ok: true }));
  await app.register(webhookRoutes, { secret: deps.webhookSecret, processor: deps.processor });
  await app.register(authRoutes, {
    store: deps.store,
    github: deps.github,
    webUrl: deps.webUrl,
    secureCookies: deps.publicUrl.startsWith("https://"),
  });
  await app.register(apiRoutes, { store: deps.store, github: deps.github, feed: deps.feed });

  // In production the server also serves the built web app.
  const webDist = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) =>
      req.method === "GET" && !req.url.startsWith("/api/") ? reply.sendFile("index.html") : reply.code(404).send({ error: "Not found" }),
    );
  }
  return app;
}
