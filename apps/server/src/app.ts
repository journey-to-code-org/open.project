import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import type { RepoGateConfig } from "@open-project/core";
import type { Store } from "@open-project/store";
import type { JobEventProcessor } from "@open-project/sync";
import type { TrackerRuntime } from "@open-project/tracker";
import Fastify, { type RouteOptions } from "fastify";
import { CONTENT_SECURITY_POLICY } from "./csp";
import type { PushRuntime } from "./push";
import type { SetupFeatures } from "./routes/api/setup";
import { loggerOptions } from "./logging";
import type { LiveFeed } from "./live-feed";
import type { GitHubPort } from "./ports";
import { apiRoutes } from "./routes/api/index";
import { authRoutes, sessionHook, type TrackerSignInClients } from "./routes/auth";
import { calendarFeedRoutes } from "./routes/calendar-feed";
import { chatInboundRoutes, type ChatInboundOptions } from "./routes/chat-inbound";
import { trackerWebhookRoutes } from "./routes/tracker-webhooks";
import { webhookRoutes } from "./routes/webhooks";

export interface AppDeps {
  store: Store;
  github: GitHubPort;
  processor: JobEventProcessor;
  feed: LiveFeed;
  sessionSecret: string;
  webhookSecret: string;
  webUrl: string;
  publicUrl: string;
  logger?: boolean;
  /** Called for every route as it is registered. schema.test.ts uses it to list the API routes. */
  onRoute?: (route: RouteOptions) => void;
  /** Per-user API limits per minute (default 60 mutations, 120 reads). */
  apiLimits?: { mutationsPerMinute?: number; readsPerMinute?: number };
  /** Parsed REPO_GATES from config. Optional so tests can leave it out (the routes then read the environment). */
  repoGates?: RepoGateConfig[];
  /** The tracker runtime (ADR 0012). Optional so tests can leave it out: the tracker routes then answer "not configured". */
  tracker?: TrackerRuntime | null;
  /** The tracker sign-in clients (ADR 0012, D52). Optional: absent means neither tracker can sign people in. */
  oauth?: TrackerSignInClients;
  /** The fetch the tracker sign-in calls. Tests pass a fake; the default is the global fetch. */
  oauthFetch?: typeof fetch;
  /** SLACK_SIGNING_SECRET for inbound Slack commands (D18). Absent or null: the Slack route answers 404. */
  slackSigningSecret?: string | null;
  /** Options for the inbound chat routes, for tests (a cipher, a fetch, shorter deadlines). */
  chatInbound?: Partial<Pick<ChatInboundOptions, "cipher" | "fetchFn" | "nowSec" | "deadlines">>;
  /** The built web app's folder (default apps/web/dist). Tests point it at a folder of their own. */
  webDist?: string;
  /** Personal push notifications (ADR 0015). Absent or null: push is off, and the push routes say so. */
  push?: PushRuntime | null;
  /** What this server has set up, for the setup checklist. Absent: nothing optional is reported as set up. */
  features?: SetupFeatures;
}

/**
 * Cache headers for the web app's files. The service worker and the manifest are checked on every load, so a
 * deploy reaches installed apps at once; Vite's /assets/ names carry a content hash, so they never change and can be
 * cached for a year. Everything else (index.html, the offline page, icons) is revalidated.
 */
export function webCacheControl(path: string): string {
  const file = path.replace(/\\/g, "/");
  if (file.includes("/assets/")) return "public, max-age=31536000, immutable";
  return "no-cache";
}

export { CONTENT_SECURITY_POLICY };

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * The mutating routes that take cross-site requests: the provider webhooks, each checked by its signature. They carry
 * no session, so a browser's Origin or Sec-Fetch-Site adds nothing to guard.
 */
const WEBHOOK_ROUTES = new Set(["/webhooks/github", "/webhooks/jira", "/webhooks/linear", "/webhooks/bridge", "/chat/slack/commands", "/chat/slack/interactions", "/chat/teams/:endpointId"]);

/**
 * Every mutation except the webhooks is refused across sites (DESIGN.md rule 17). The decision uses the
 * route the router matched, not the raw URL, because the router percent-decodes the path: POST
 * /auth/%6Cogout reaches the logout handler while its raw URL matches no prefix. A request that
 * matched no route is guarded too.
 */
export function isGuardedMutation(method: string, routeUrl: string | undefined): boolean {
  // A request that matched no route is guarded too.
  return MUTATING.has(method) && (routeUrl === undefined || !WEBHOOK_ROUTES.has(routeUrl));
}

export async function buildApp(deps: AppDeps) {
  const app = Fastify({ logger: deps.logger ? loggerOptions() : false, trustProxy: true });
  const allowedOrigins = new Set([new URL(deps.webUrl).origin, new URL(deps.publicUrl).origin]);
  if (deps.onRoute) {
    const onRoute = deps.onRoute;
    app.addHook("onRoute", (route) => onRoute(route));
  }

  await app.register(cookie, { secret: deps.sessionSecret });
  app.decorateRequest("githubId", null);
  app.addHook("onRequest", sessionHook(deps.store));

  app.addHook("onRequest", async (req, reply) => {
    if (!isGuardedMutation(req.method, req.routeOptions.url)) return;
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    // A browser always sends one of these on a POST. Neither header means a non-browser client.
    if (origin !== undefined && !allowedOrigins.has(origin)) return reply.code(403).send({ error: "Cross-site request refused" });
    if (origin === undefined && site !== undefined && site !== "same-origin" && site !== "none") {
      return reply.code(403).send({ error: "Cross-site request refused" });
    }
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("content-security-policy", CONTENT_SECURITY_POLICY);
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "same-origin");
    return payload;
  });

  app.get("/healthz", async () => ({ ok: true }));
  await app.register(webhookRoutes, { secret: deps.webhookSecret, processor: deps.processor });
  await app.register(trackerWebhookRoutes, { tracker: deps.tracker ?? null });
  // Inbound chat commands (D18): signed by Slack or Teams, never by a session.
  await app.register(chatInboundRoutes, {
    store: deps.store,
    forUser: (githubId) => deps.github.forUser(githubId),
    webUrl: deps.webUrl,
    slackSigningSecret: deps.slackSigningSecret ?? null,
    ...deps.chatInbound,
  });
  // The public calendar feed (no session). Registered before the SPA not-found handler, so it wins.
  await app.register(calendarFeedRoutes, { store: deps.store, github: deps.github });
  await app.register(authRoutes, {
    store: deps.store,
    github: deps.github,
    feed: deps.feed,
    webUrl: deps.webUrl,
    publicUrl: deps.publicUrl,
    // The parsed scheme, so an upper-case HTTPS:// public URL still gets Secure cookies (R3-secure).
    secureCookies: new URL(deps.publicUrl).protocol === "https:",
    tracker: deps.tracker ?? null,
    oauth: deps.oauth,
    oauthFetch: deps.oauthFetch,
  });
  await app.register(apiRoutes, {
    store: deps.store,
    github: deps.github,
    feed: deps.feed,
    limits: deps.apiLimits,
    repoGates: deps.repoGates,
    tracker: deps.tracker ?? null,
    publicUrl: deps.publicUrl,
    push: deps.push ?? null,
    ...(deps.features ? { features: deps.features } : {}),
  });

  // In production the server also serves the built web app.
  const webDist = deps.webDist ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      wildcard: false,
      cacheControl: false,
      setHeaders: (res, path) => {
        res.header("cache-control", webCacheControl(path));
        if (path.endsWith(".webmanifest")) res.header("content-type", "application/manifest+json; charset=utf-8");
      },
    });
    app.setNotFoundHandler((req, reply) =>
      req.method === "GET" && !req.url.startsWith("/api/") ? reply.sendFile("index.html") : reply.code(404).send({ error: "Not found" }),
    );
  }
  return app;
}
