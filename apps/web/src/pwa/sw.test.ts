import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";

// public/sw.js runs as is, in a sandbox: `self`, `caches` and `fetch` are stand-ins that record what it does.
const SOURCE = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://open-project.example";

type Res = { ok: boolean; type: string; body: string; clone: () => Res };
const response = (body: string, ok = true): Res => ({ ok, type: "basic", body, clone: () => response(body, ok) });

function load(network: (url: string) => Promise<Res>) {
  const store = new Map<string, Map<string, Res>>();
  const listeners: Record<string, (event: unknown) => void> = {};
  const fetched: string[] = [];
  const keyOf = (r: { url: string } | string) => (typeof r === "string" ? new URL(r, ORIGIN).href : r.url);
  const caches = {
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map());
      const c = store.get(name)!;
      return {
        addAll: async (urls: string[]) => urls.forEach((u) => c.set(keyOf(u), response(`precached ${u}`))),
        put: async (req: { url: string }, res: Res) => void c.set(keyOf(req), res),
      };
    },
    match: async (req: { url: string } | string) => {
      for (const c of store.values()) if (c.has(keyOf(req))) return c.get(keyOf(req));
      return undefined;
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const windows: { url: string; navigated?: string; focused?: boolean; navigate: (u: string) => Promise<unknown>; focus: () => Promise<unknown> }[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (event: unknown) => void) => (listeners[type] = fn),
    skipWaiting: async () => undefined,
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }) },
    clients: {
      claim: async () => undefined,
      matchAll: async () => windows,
      openWindow: async (url: string) => void opened.push(url),
    },
  };
  const fetch = (req: { url: string }) => {
    fetched.push(req.url);
    return network(req.url);
  };
  runInNewContext(SOURCE, { self, caches, fetch, URL, Promise });

  /** Dispatches a fetch; resolves what the worker answered with, or "untouched" when it left it to the network. */
  async function request(path: string, init: { method?: string; mode?: string } = {}) {
    let answered: Promise<Res | undefined> | null = null;
    const waits: Promise<unknown>[] = [];
    listeners.fetch!({
      request: { url: new URL(path, ORIGIN).href, method: init.method ?? "GET", mode: init.mode ?? "cors" },
      respondWith: (p: Promise<Res | undefined>) => (answered = p),
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    if (!answered) return "untouched" as const;
    const result = await answered;
    await Promise.all(waits);
    return result;
  }
  async function lifecycle(type: "install" | "activate") {
    const waits: Promise<unknown>[] = [];
    listeners[type]!({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  /** A push with this JSON (or raw text) as its data; resolves once the worker is done with it. */
  async function push(data: unknown) {
    const waits: Promise<unknown>[] = [];
    const payload = data === undefined ? null : { json: () => (typeof data === "string" ? JSON.parse(data) : data) };
    listeners.push!({ data: payload, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  async function click(url: unknown) {
    const waits: Promise<unknown>[] = [];
    let closed = false;
    listeners.notificationclick!({ notification: { data: { url }, close: () => (closed = true) }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
    return closed;
  }
  function openWindow(url: string) {
    const w = {
      url,
      navigate: async (u: string) => ((w as { navigated?: string }).navigated = u, w),
      focus: async () => ((w as { focused?: boolean }).focused = true),
    };
    windows.push(w);
    return w as typeof w & { navigated?: string; focused?: boolean };
  }
  return { request, lifecycle, store, fetched, push, click, shown, opened, openWindow };
}

describe("service worker (public/sw.js)", () => {
  let online = true;
  let sw: ReturnType<typeof load>;
  beforeEach(async () => {
    online = true;
    sw = load(async (url) => {
      if (!online) throw new TypeError("Failed to fetch");
      return response(`network ${new URL(url).pathname}`);
    });
    await sw.lifecycle("install");
    await sw.lifecycle("activate");
  });

  it("precaches the offline page, the manifest and the icons on install", () => {
    expect([...sw.store.get("op-shell-v1")!.keys()].map((k) => new URL(k).pathname).sort()).toEqual(
      ["/icons/icon-192.png", "/icons/icon-512.png", "/icons/icon.svg", "/manifest.webmanifest", "/offline.html"].sort(),
    );
  });

  it.each(["/api/me", "/api/projects/PVT_1", "/api/events", "/auth/github/login", "/calendar/feed/abc.ics", "/chat/slack/commands", "/webhooks/github", "/healthz"])(
    "never touches the server's route %s, so the signed-in person's data is never cached",
    async (path) => {
      expect(await sw.request(path)).toBe("untouched");
      expect(await sw.request(path, { mode: "navigate" })).toBe("untouched");
    },
  );

  it("leaves writes and other sites alone", async () => {
    expect(await sw.request("/assets/index-abc.js", { method: "POST" })).toBe("untouched");
    expect(await sw.request("https://avatars.githubusercontent.com/u/1")).toBe("untouched");
  });

  it("loads pages from the network, and shows the offline page without one", async () => {
    expect((await sw.request("/", { mode: "navigate" }))).toMatchObject({ body: "network /" });
    online = false;
    expect((await sw.request("/#/projects/acme/1/board", { mode: "navigate" }))).toMatchObject({ body: "precached /offline.html" });
  });

  it("caches the content-hashed assets on first load and serves them from the cache after, even offline", async () => {
    expect((await sw.request("/assets/index-abc.js"))).toMatchObject({ body: "network /assets/index-abc.js" });
    expect(sw.store.get("op-assets-v1")?.size).toBe(1);
    online = false;
    const before = sw.fetched.length;
    expect((await sw.request("/assets/index-abc.js"))).toMatchObject({ body: "network /assets/index-abc.js" });
    expect(sw.fetched.length).toBe(before);
  });

  it("does not cache a failed asset response", async () => {
    const failing = load(async () => response("server error", false));
    await failing.request("/assets/missing.js");
    expect(failing.store.get("op-assets-v1")).toBeUndefined();
  });

  it("removes caches from an older version when it activates", async () => {
    sw.store.set("op-shell-v0", new Map());
    sw.store.set("someone-elses-cache", new Map());
    await sw.lifecycle("activate");
    expect([...sw.store.keys()].sort()).toEqual(["op-shell-v1", "someone-elses-cache"]);
  });

  it("shows a pushed notification with the app's icon, linking to a page of this site", async () => {
    await sw.push({ title: "Review requested", body: "acme/app#12 (pull request)", url: "/#/pulls/acme/app/12", tag: "review_requested:acme/app#12" });
    expect(sw.shown).toEqual([
      {
        title: "Review requested",
        options: { body: "acme/app#12 (pull request)", tag: "review_requested:acme/app#12", icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", data: { url: `${ORIGIN}/#/pulls/acme/app/12` } },
      },
    ]);
  });

  it("never links a notification off this site, and ignores a push that isn't one of ours", async () => {
    await sw.push({ title: "x", body: "y", url: "https://evil.example/phish" });
    expect((sw.shown[0]!.options.data as { url: string }).url).toBe(`${ORIGIN}/`);
    await sw.push("not json{");
    await sw.push({ nope: true });
    await sw.push(undefined);
    expect(sw.shown).toHaveLength(1);
  });

  it("opens the notification's page in an open window, or a new one", async () => {
    expect(await sw.click(`${ORIGIN}/#/discussions/acme/app/3`)).toBe(true);
    expect(sw.opened).toEqual([`${ORIGIN}/#/discussions/acme/app/3`]);
    const w = sw.openWindow(`${ORIGIN}/#/`);
    await sw.click(`${ORIGIN}/#/pulls/acme/app/12`);
    expect(w.navigated).toBe(`${ORIGIN}/#/pulls/acme/app/12`);
    expect(w.focused).toBe(true);
  });
});
