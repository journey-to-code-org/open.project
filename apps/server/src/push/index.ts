// Personal push notifications (ADR 0015). The resolver names one job per person ("push:<githubId>") for the people an
// event concerns who have a device and that kind of notification on. The job reads the item as that person, so GitHub
// decides what they may see, and sends one Web Push message to each of their devices.
import type { ActingGateways } from "@open-project/core";
import type { PushCategory, PushTarget, Store } from "@open-project/store";
import type { JobEvent, JobEventSink, Logger } from "@open-project/sync";
import { ReauthRequired } from "../tokens";
import { categoryOf, pushMessage, type PushMessage } from "./message";

export { isAllowedPushEndpoint, pushDeviceLabel } from "./endpoint";
export { categoryOf, pushMessage, type PushMessage } from "./message";

/** Sends one message to one device. Resolves the push service's status; throws a PushGoneError when the device is gone. */
export type PushSend = (target: Pick<PushTarget, "endpoint" | "keys">, message: PushMessage) => Promise<void>;

/** The push service no longer knows this device (HTTP 404 or 410): it is removed. */
export class PushGoneError extends Error {
  constructor() {
    super("push subscription is gone");
    this.name = "PushGoneError";
  }
}

export interface PushDeps {
  store: Pick<Store, "pushTargets" | "pushPreferences" | "pushRecipients" | "removePushDevice" | "markPushSent">;
  forUser: (githubId: number) => Promise<Pick<ActingGateways, "notifications">>;
  send: PushSend;
  publicKey: string;
  publicUrl: string;
  now?: () => number;
  log?: Logger;
}

export interface PushRuntime {
  /** The VAPID public key browsers subscribe with. */
  publicKey: string;
  /** "push:<id>" for each person the event concerns who wants this kind of notification on a device. */
  sinkNames(event: JobEvent): Promise<string[]>;
  sinkFor(name: string): JobEventSink | null;
  /** A test message to every device of one person. Resolves how many devices it reached. */
  sendTest(githubId: number): Promise<{ sent: number; removed: number }>;
}

const SINK = /^push:([1-9][0-9]{0,14})$/;

function enabled(p: { reviewRequested: boolean; assigned: boolean; mentioned: boolean }, c: PushCategory): boolean {
  return c === "review_requested" ? p.reviewRequested : c === "assigned" ? p.assigned : p.mentioned;
}

export function createPush(deps: PushDeps): PushRuntime {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console;

  /** Sends to every device; a gone device is removed. Best effort: one failing device doesn't stop the others. */
  async function deliver(githubId: number, message: PushMessage): Promise<{ sent: number; removed: number }> {
    let sent = 0;
    let removed = 0;
    for (const target of await deps.store.pushTargets(githubId)) {
      try {
        await deps.send(target, message);
        await deps.store.markPushSent(target.id, now());
        sent++;
      } catch (err) {
        if (err instanceof PushGoneError) {
          await deps.store.removePushDevice(null, target.id);
          removed++;
        } else {
          log.warn({ err: err instanceof Error ? err.name : "Error", device: target.id }, "push send failed");
        }
      }
    }
    return { sent, removed };
  }

  return {
    publicKey: deps.publicKey,

    async sinkNames(event) {
      if (!event.notify || event.notify.userIds.length === 0) return [];
      const ids = await deps.store.pushRecipients(event.notify.userIds, event.notify.category);
      return ids.map((id) => `push:${id}`);
    },

    sinkFor(name) {
      const match = SINK.exec(name);
      if (!match) return null;
      const githubId = Number(match[1]);
      return {
        name,
        async handle(event: JobEvent) {
          const category = categoryOf(event.kind);
          if (!category || !event.nodeId) return;
          // Turned off since the job was written: nothing to send.
          if (!enabled(await deps.store.pushPreferences(githubId), category)) return;
          let subject;
          try {
            subject = await (await deps.forUser(githubId)).notifications.subject(event.nodeId);
          } catch (err) {
            // The person's GitHub sign-in is gone: no read as them, so nothing is sent. Not retried.
            if (err instanceof ReauthRequired) return;
            throw err;
          }
          // GitHub says they cannot read it (any more): nothing is sent.
          if (!subject) return;
          await deliver(githubId, pushMessage(category, subject, deps.publicUrl));
        },
      };
    },

    sendTest(githubId) {
      return deliver(githubId, {
        title: "Notifications are on",
        body: "open.project will tell you here when you're asked to review, assigned, or mentioned.",
        url: `${deps.publicUrl.replace(/\/$/, "")}/#/settings`,
        tag: "test",
      });
    },
  };
}

/** Sends with the web-push library, signed with the VAPID keys. 404 and 410 mean the device is gone. */
export async function webPushSender(vapid: { publicKey: string; privateKey: string; subject: string }): Promise<PushSend> {
  const webpush = (await import("web-push")).default;
  return async (target, message) => {
    try {
      await webpush.sendNotification({ endpoint: target.endpoint, keys: target.keys }, JSON.stringify(message), {
        vapidDetails: vapid,
        TTL: 24 * 60 * 60,
        urgency: "normal",
        timeout: 10_000,
      });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) throw new PushGoneError();
      throw err;
    }
  };
}
