import type { FastifyInstance } from "fastify";
import { isAllowedPushEndpoint, pushDeviceLabel, type PushRuntime } from "../../push";
import type { ApiOptions } from "./shared";

const base64url = { type: "string", minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9_=-]+$" } as const;
const deviceId = { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" } as const;

/**
 * The signed-in person's push notifications (ADR 0015): the key to subscribe with, their devices, and which kinds of
 * notification they want. Everything here is about the caller only. Without VAPID keys, push is off: GET says so and
 * the writes answer 404.
 */
export async function pushRoutes(app: FastifyInstance, opts: ApiOptions & { push?: PushRuntime | null }) {
  const push = opts.push ?? null;

  app.get("/api/me/push", async (req) => {
    const id = req.githubId!;
    return {
      available: push !== null,
      publicKey: push?.publicKey ?? null,
      devices: push ? (await opts.store.pushDevices(id)).map(({ id: deviceId, label, createdAt, lastSentAt }) => ({ id: deviceId, label, createdAt, lastSentAt })) : [],
      preferences: await opts.store.pushPreferences(id),
    };
  });

  app.post<{ Body: { endpoint: string; keys: { p256dh: string; auth: string } } }>(
    "/api/me/push/devices",
    {
      schema: {
        body: {
          type: "object",
          required: ["endpoint", "keys"],
          additionalProperties: false,
          properties: {
            endpoint: { type: "string", minLength: 10, maxLength: 2048 },
            keys: { type: "object", required: ["p256dh", "auth"], additionalProperties: false, properties: { p256dh: base64url, auth: base64url } },
          },
        },
      },
    },
    async (req, reply) => {
      if (!push) return reply.code(404).send({ error: "Push notifications are not set up on this server" });
      // The server will POST to this URL: only the browsers' own push services are accepted.
      if (!isAllowedPushEndpoint(req.body.endpoint)) return reply.code(400).send({ error: "That is not a browser push service this server sends to" });
      const device = await opts.store.addPushDevice({
        githubId: req.githubId!,
        endpoint: req.body.endpoint,
        keys: req.body.keys,
        label: pushDeviceLabel(req.headers["user-agent"]),
      });
      return reply.code(201).send({ id: device.id, label: device.label, createdAt: device.createdAt, lastSentAt: device.lastSentAt });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/me/push/devices/:id",
    { schema: { params: { type: "object", required: ["id"], properties: { id: deviceId } } } },
    async (req, reply) => {
      const removed = await opts.store.removePushDevice(req.githubId!, req.params.id);
      return removed ? reply.code(204).send() : reply.code(404).send({ error: "No such device" });
    },
  );

  app.put<{ Body: { reviewRequested: boolean; assigned: boolean; mentioned: boolean } }>(
    "/api/me/push/preferences",
    {
      schema: {
        body: {
          type: "object",
          required: ["reviewRequested", "assigned", "mentioned"],
          additionalProperties: false,
          properties: { reviewRequested: { type: "boolean" }, assigned: { type: "boolean" }, mentioned: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      await opts.store.setPushPreferences(req.githubId!, req.body);
      return reply.code(204).send();
    },
  );

  app.post("/api/me/push/test", async (req, reply) => {
    if (!push) return reply.code(404).send({ error: "Push notifications are not set up on this server" });
    return push.sendTest(req.githubId!);
  });
}
