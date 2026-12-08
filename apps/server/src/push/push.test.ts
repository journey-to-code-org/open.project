import type { NotificationSubject } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { ReauthRequired } from "../tokens";
import { categoryOf, createPush, isAllowedPushEndpoint, pushDeviceLabel, pushMessage, PushGoneError, type PushSend } from "./index";

describe("isAllowedPushEndpoint", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/QK7",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
  ])("accepts the browsers' push service %s", (url) => expect(isAllowedPushEndpoint(url)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://evil.example/fcm.googleapis.com",
    "https://fcm.googleapis.com.evil.example/x",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "not a url",
  ])("refuses %s, so the server can't be pointed elsewhere", (url) => expect(isAllowedPushEndpoint(url)).toBe(false));
});

describe("pushDeviceLabel", () => {
  it("names the browser and the system only", () => {
    expect(pushDeviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")).toBe("Chrome on macOS");
    expect(pushDeviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")).toBe("Safari on iOS");
    expect(pushDeviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0")).toBe("Edge on Windows");
    expect(pushDeviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe("Firefox on Linux");
    expect(pushDeviceLabel(undefined)).toBe("A browser");
  });
});

const subject = (over: Partial<NotificationSubject> = {}): NotificationSubject => ({ kind: "pull_request", repository: "acme/app", number: 12, title: "Add Slack buttons", public: false, ...over });

describe("pushMessage", () => {
  it("leaves a private title out, and links to open.project's page", () => {
    expect(pushMessage("review_requested", subject(), "https://op.example/")).toEqual({
      title: "Review requested",
      body: "acme/app#12 (pull request)",
      url: "https://op.example/#/pulls/acme/app/12",
      tag: "review_requested:acme/app#12",
    });
  });
  it("shows the title for a public repository, shortened", () => {
    const m = pushMessage("mentioned", subject({ kind: "discussion", public: true, title: "x".repeat(200) }), "https://op.example");
    expect(m.title).toBe("You were mentioned");
    expect(m.body.startsWith("acme/app#12: xxx")).toBe(true);
    expect(m.body.length).toBeLessThan(140);
    expect(m.url).toBe("https://op.example/#/discussions/acme/app/12");
  });
  it("knows which job kinds are notifications", () => {
    expect(categoryOf("pull_request.review_requested")).toBe("review_requested");
    expect(categoryOf("issue.assigned")).toBe("assigned");
    expect(categoryOf("pull_request_review_comment.created")).toBe("mentioned");
    expect(categoryOf("issue.closed")).toBeNull();
  });
});

const event = (over: Partial<JobEvent> = {}): JobEvent => ({
  deliveryId: "d1",
  kind: "pull_request.review_requested",
  subject: "pull_request",
  action: "review_requested",
  installationId: 1,
  owner: "acme",
  nodeId: "PR_1",
  projectNodeId: null,
  contentNodeId: null,
  repositoryNodeId: "R_1",
  headSha: null,
  ...over,
});

async function setup(o: { subject?: NotificationSubject | null; send?: PushSend; forUser?: () => Promise<never> } = {}) {
  const store = new MemoryStore();
  await store.upsertUser({ githubId: 42, login: "ada", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  const send = vi.fn<PushSend>(o.send ?? (async () => {}));
  const read = vi.fn(async () => (o.subject === undefined ? subject() : o.subject));
  const push = createPush({
    store,
    forUser: o.forUser ?? (async () => ({ notifications: { subject: read } })),
    send,
    publicKey: "pk",
    publicUrl: "https://op.example",
    now: () => 1_700_000_000_000,
    log: { warn: vi.fn(), error: vi.fn() },
  });
  const device = (n: string) => store.addPushDevice({ githubId: 42, endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: "p", auth: "a" }, label: n });
  return { store, push, send, read, device };
}

describe("push sink", () => {
  it("names a job only for people with a device and that kind on", async () => {
    const { push, store, device } = await setup();
    expect(await push.sinkNames(event({ notify: { category: "review_requested", userIds: [42, 43] } }))).toEqual([]);
    await device("a");
    expect(await push.sinkNames(event({ notify: { category: "review_requested", userIds: [42, 43] } }))).toEqual(["push:42"]);
    await store.setPushPreferences(42, { reviewRequested: false, assigned: true, mentioned: true });
    expect(await push.sinkNames(event({ notify: { category: "review_requested", userIds: [42] } }))).toEqual([]);
    expect(await push.sinkNames(event())).toEqual([]);
  });

  it("reads the item as the person and sends to each of their devices", async () => {
    const { push, send, read, device, store } = await setup();
    await device("a");
    await device("b");
    await push.sinkFor("push:42")!.handle(event());
    expect(read).toHaveBeenCalledWith("PR_1");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![1]).toMatchObject({ title: "Review requested", body: "acme/app#12 (pull request)" });
    expect((await store.pushDevices(42)).every((d) => d.lastSentAt === 1_700_000_000_000)).toBe(true);
  });

  it("sends nothing when GitHub says the person can't read it, or their sign-in is gone", async () => {
    const hidden = await setup({ subject: null });
    await hidden.device("a");
    await hidden.push.sinkFor("push:42")!.handle(event());
    expect(hidden.send).not.toHaveBeenCalled();

    const signedOut = await setup({
      forUser: async () => {
        throw new ReauthRequired(42);
      },
    });
    await signedOut.device("a");
    await expect(signedOut.push.sinkFor("push:42")!.handle(event())).resolves.toBeUndefined();
    expect(signedOut.send).not.toHaveBeenCalled();
  });

  it("re-checks the person's switch when the job runs", async () => {
    const { push, send, device, store } = await setup();
    await device("a");
    await store.setPushPreferences(42, { reviewRequested: false, assigned: true, mentioned: true });
    await push.sinkFor("push:42")!.handle(event());
    expect(send).not.toHaveBeenCalled();
  });

  it("removes a device the push service says is gone, and keeps sending to the others", async () => {
    const { push, store, device } = await setup({
      send: async (target) => {
        if (target.endpoint.endsWith("/gone")) throw new PushGoneError();
      },
    });
    await device("gone");
    await device("ok");
    await push.sinkFor("push:42")!.handle(event());
    expect((await store.pushDevices(42)).map((d) => d.label)).toEqual(["ok"]);
  });

  it("ignores events that are not notifications, and names it owns", async () => {
    const { push, send, device } = await setup();
    await device("a");
    await push.sinkFor("push:42")!.handle(event({ kind: "pull_request.closed" }));
    expect(send).not.toHaveBeenCalled();
    expect(push.sinkFor("chat:1")).toBeNull();
    expect(push.sinkFor("push:ada")).toBeNull();
  });

  it("sends a test to every device", async () => {
    const { push, send, device } = await setup();
    await device("a");
    expect(await push.sendTest(42)).toEqual({ sent: 1, removed: 0 });
    expect(send.mock.calls[0]![1]).toMatchObject({ title: "Notifications are on", url: "https://op.example/#/settings" });
  });
});
