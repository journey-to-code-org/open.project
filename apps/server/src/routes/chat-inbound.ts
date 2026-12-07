// Inbound chat commands (D18, ADR 0013): a Slack slash command and Teams outgoing webhooks.
//
// Neither carries a session. Each request is checked by its platform's signature over the raw body before anything
// else: Slack's v0 signature under SLACK_SIGNING_SECRET, and Teams' HMAC under the endpoint's security token. The
// command then acts as the GitHub person linked to the chat user (packages/chat/src/inbound.ts).
//
// Both platforms want an answer within a few seconds (Slack 3, Teams 5). A command still running at the deadline gets a
// holding answer. On Slack the result follows through the request's response_url; Teams has no such path, so its holding
// answer says to check the project before sending a change again.
import {
  handleInbound,
  handleSlackAction,
  isSlackActionResponseUrl,
  isSlackResponseUrl,
  parseSlackActionPayload,
  registeredChat,
  teamsCommandText,
  verifySlackSignature,
  verifyTeamsSignature,
  type InboundCommand,
  type InboundReply,
} from "@open-project/chat";
import type { ActingGateways } from "@open-project/core";
import type { Store } from "@open-project/store";
import type { FastifyInstance } from "fastify";

export interface ChatInboundOptions {
  store: Store;
  forUser(githubId: number): Promise<ActingGateways>;
  webUrl: string;
  /** Null: the Slack route answers 404, as if it did not exist. */
  slackSigningSecret: string | null;
  /** Opens sealed Teams tokens. Defaults to the registered chat runtime's cipher; null answers 404 for Teams. */
  cipher?: { open(s: string): string } | null;
  fetchFn?: typeof fetch;
  nowSec?: () => number;
  /** Milliseconds before the holding answer: Slack 2,500 and Teams 4,000 by default. Tests shorten them. */
  deadlines?: { slack?: number; teams?: number };
}

const SLACK_HOLD = "Working on it. The answer follows here in a moment.";
const TEAMS_HOLD = "GitHub is slow to answer. If you asked for a change, check the project before sending it again.";
const FAILED = "Something went wrong talking to GitHub. Try again in a moment.";

type Settled = { done: true; reply: InboundReply } | { done: false };

/** The reply, or { done: false } when `ms` passes first. The work keeps running either way. */
function within(work: Promise<InboundReply>, ms: number): Promise<Settled> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ done: false }), ms);
    work.then(
      (reply) => {
        clearTimeout(timer);
        resolve({ done: true, reply });
      },
      () => {
        clearTimeout(timer);
        resolve({ done: true, reply: { text: FAILED, private: true } });
      },
    );
  });
}

function slackBody(reply: InboundReply) {
  // A private reply is ephemeral: only the sender sees it. Links are not unfurled, so no preview leaks a title.
  return {
    response_type: reply.private ? "ephemeral" : "in_channel",
    text: reply.text,
    ...(reply.blocks ? { blocks: reply.blocks } : {}),
    unfurl_links: false,
    unfurl_media: false,
  };
}

export async function chatInboundRoutes(app: FastifyInstance, opts: ChatInboundOptions) {
  // Encapsulated: only these routes see bodies as raw strings, for the signature checks.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));
  app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));
  const fetchFn = opts.fetchFn ?? fetch;
  const nowSec = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const deps = { store: opts.store, forUser: opts.forUser, webUrl: opts.webUrl };

  const run = (cmd: InboundCommand, log: { error(o: unknown, m: string): void }): Promise<InboundReply> =>
    handleInbound(deps, cmd).catch((err: unknown) => {
      log.error({ err: err instanceof Error ? err.name : "Error", platform: cmd.platform }, "chat command failed");
      throw err;
    });

  app.post("/chat/slack/commands", async (req, reply) => {
    if (!opts.slackSigningSecret) return reply.code(404).send({ error: "Not found" });
    const raw = typeof req.body === "string" ? req.body : "";
    const timestamp = req.headers["x-slack-request-timestamp"];
    const signature = req.headers["x-slack-signature"];
    const valid =
      typeof timestamp === "string" &&
      typeof signature === "string" &&
      verifySlackSignature({ signingSecret: opts.slackSigningSecret, timestamp, rawBody: raw, signature, nowSec: nowSec() });
    if (!valid) return reply.code(401).send({ error: "bad signature" });

    const form = new URLSearchParams(raw);
    // Slack checks the certificate with ssl_check=1 and expects a plain 200.
    if (form.get("ssl_check") === "1") return reply.code(200).send();
    const workspaceId = form.get("team_id");
    const channelId = form.get("channel_id");
    const userId = form.get("user_id");
    if (!workspaceId || !channelId || !userId) return reply.code(400).send({ error: "missing fields" });

    const cmd: InboundCommand = { platform: "slack", workspaceId, channelId, userId, text: form.get("text") ?? "" };
    const work = run(cmd, req.log);
    const settled = await within(work, opts.deadlines?.slack ?? 2500);
    if (settled.done) return reply.send(slackBody(settled.reply));

    // Too slow for Slack's 3 seconds: hold, then post the result to response_url when it is ready.
    const responseUrl = form.get("response_url") ?? "";
    if (isSlackResponseUrl(responseUrl)) {
      void work
        .catch((): InboundReply => ({ text: FAILED, private: true }))
        .then((late) =>
          fetchFn(responseUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(slackBody(late)) }),
        )
        .catch(() => req.log.warn({ platform: "slack" }, "chat command: the late answer could not be posted"));
    }
    return reply.send({ response_type: "ephemeral", text: SLACK_HOLD });
  });

  /**
   * A click on the interactive board (packages/chat/src/slack-actions.ts). Signed like a slash command. Slack wants an
   * answer within 3 seconds, so the click is acknowledged at once and the result goes to the action's response_url:
   * the board, replaced in place, or a private message.
   */
  app.post("/chat/slack/interactions", async (req, reply) => {
    if (!opts.slackSigningSecret) return reply.code(404).send({ error: "Not found" });
    const raw = typeof req.body === "string" ? req.body : "";
    const timestamp = req.headers["x-slack-request-timestamp"];
    const signature = req.headers["x-slack-signature"];
    const valid =
      typeof timestamp === "string" &&
      typeof signature === "string" &&
      verifySlackSignature({ signingSecret: opts.slackSigningSecret, timestamp, rawBody: raw, signature, nowSec: nowSec() });
    if (!valid) return reply.code(401).send({ error: "bad signature" });

    let payload: unknown;
    try {
      payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "");
    } catch {
      return reply.code(400).send({ error: "invalid payload" });
    }
    const action = parseSlackActionPayload(payload);
    // Anything but a block action (a shortcut, a view submission) is acknowledged and ignored.
    if (!action) return reply.code(200).send();
    if (!isSlackActionResponseUrl(action.responseUrl)) return reply.code(400).send({ error: "bad response_url" });

    const post = (body: Record<string, unknown>) =>
      fetchFn(action.responseUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    void handleSlackAction(deps, action)
      .then((result) => {
        if (!result) return;
        if ("replace" in result) return post({ replace_original: true, text: result.replace.text, blocks: result.replace.blocks, unfurl_links: false, unfurl_media: false });
        return post({ response_type: "ephemeral", replace_original: false, text: result.message });
      })
      .catch((err: unknown) => {
        req.log.error({ err: err instanceof Error ? err.name : "Error", platform: "slack" }, "chat action failed");
        return post({ response_type: "ephemeral", replace_original: false, text: FAILED });
      })
      .catch(() => req.log.warn({ platform: "slack" }, "chat action: the answer could not be posted"));
    return reply.code(200).send();
  });

  app.post<{ Params: { endpointId: string } }>(
    "/chat/teams/:endpointId",
    { schema: { params: { type: "object", required: ["endpointId"], properties: { endpointId: { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" } } } } },
    async (req, reply) => {
      const cipher = opts.cipher === undefined ? (registeredChat()?.cipher ?? null) : opts.cipher;
      const endpoint = await opts.store.getTeamsEndpoint(req.params.endpointId);
      // An unknown endpoint, one without its token, and a server without a cipher all look the same from outside.
      if (!cipher || !endpoint?.secretSealed) return reply.code(404).send({ error: "Not found" });
      const raw = typeof req.body === "string" ? req.body : "";
      const authorization = req.headers.authorization;
      if (!verifyTeamsSignature({ securityToken: cipher.open(endpoint.secretSealed), rawBody: raw, authorization })) {
        return reply.code(401).send({ error: "bad signature" });
      }

      let activity: Record<string, any>;
      try {
        activity = JSON.parse(raw);
      } catch {
        return reply.code(400).send({ error: "invalid json" });
      }
      // VERIFY against a live request (LV5): the tenant and channel ids, and aadObjectId on the sender.
      const workspaceId = activity?.channelData?.tenant?.id ?? activity?.conversation?.tenantId;
      const channelId = activity?.channelData?.channel?.id ?? String(activity?.conversation?.id ?? "").split(";")[0];
      const userId = activity?.from?.aadObjectId ?? activity?.from?.id;
      if (typeof workspaceId !== "string" || typeof channelId !== "string" || !channelId || typeof userId !== "string") {
        return reply.send({ type: "message", text: "This message could not be read. Send it from a team channel." });
      }

      const cmd: InboundCommand = { platform: "teams", workspaceId, channelId, userId, text: teamsCommandText(String(activity.text ?? "")) };
      const settled = await within(run(cmd, req.log), opts.deadlines?.teams ?? 4000);
      if (!settled.done) return reply.send({ type: "message", text: TEAMS_HOLD });
      // Teams shows every answer to the channel; inbound.ts has already cut private content down for it.
      return reply.send({ type: "message", text: settled.reply.text });
    },
  );
}
