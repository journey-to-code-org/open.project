// open.project's service worker. It makes the app installable and opens an offline page when there is no
// network. It caches only the app's own static files: the built, content-hashed assets under /assets/, the icons,
// the manifest and the offline page. It never caches anything from the server's routes (/api, /auth, /calendar,
// /chat, /webhooks, /healthz): those carry the signed-in person's GitHub data, which stays on GitHub (ADR 0001).
// Pages are always fetched from the network, so a deploy shows up on the next load. Plain JavaScript, served
// as is from apps/web/public; sw.test.ts runs it in a sandbox.

const VERSION = "v1";
const SHELL = `op-shell-${VERSION}`;
const ASSETS = `op-assets-${VERSION}`;
const OFFLINE_URL = "/offline.html";
const PRECACHE = [OFFLINE_URL, "/manifest.webmanifest", "/icons/icon.svg", "/icons/icon-192.png", "/icons/icon-512.png"];
const SERVER_PREFIXES = ["/api/", "/auth/", "/calendar/", "/chat/", "/webhooks/", "/healthz"];

/** How a GET for `url` is answered: "network-only" (not touched), "page", "asset" or "shell". */
function strategyFor(request) {
  if (request.method !== "GET") return "network-only";
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return "network-only";
  if (SERVER_PREFIXES.some((prefix) => url.pathname === prefix.replace(/\/$/, "") || url.pathname.startsWith(prefix))) return "network-only";
  if (request.mode === "navigate") return "page";
  if (url.pathname.startsWith("/assets/")) return "asset";
  if (PRECACHE.includes(url.pathname) || url.pathname.startsWith("/icons/")) return "shell";
  return "network-only";
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith("op-") && key !== SHELL && key !== ASSETS).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const strategy = strategyFor(event.request);
  if (strategy === "network-only") return;

  if (strategy === "page") {
    // Network first: the newest app after a deploy. Offline, the offline page.
    event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE_URL)));
    return;
  }

  // Assets are content-hashed, so a cached copy never goes stale: cache first. The shell files (icons, manifest,
  // offline page) are served from the cache and refreshed behind it.
  const cacheName = strategy === "asset" ? ASSETS : SHELL;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached && strategy === "asset") return cached;
      const fresh = fetch(event.request).then((response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          event.waitUntil(caches.open(cacheName).then((cache) => cache.put(event.request, copy)));
        }
        return response;
      });
      if (cached) {
        event.waitUntil(fresh.catch(() => undefined));
        return cached;
      }
      return fresh;
    }),
  );
});

// ---- Personal push notifications (ADR 0015). The server sends { title, body, url, tag }; the item's title is in
// the body only for a public repository. A click opens that page of open.project in an open window, or a new one.

/** The message, or null for anything that isn't one of ours. Links stay on this site. */
function readPush(data) {
  let m;
  try {
    m = data ? data.json() : null;
  } catch {
    return null;
  }
  if (!m || typeof m.title !== "string" || typeof m.body !== "string") return null;
  let url = new URL("/", self.location.origin).href;
  try {
    const target = new URL(m.url, self.location.origin);
    if (target.origin === self.location.origin) url = target.href;
  } catch {
    // keep the home page
  }
  return { title: m.title.slice(0, 120), body: m.body.slice(0, 300), tag: typeof m.tag === "string" ? m.tag.slice(0, 120) : undefined, url };
}

self.addEventListener("push", (event) => {
  const m = readPush(event.data);
  if (!m) return;
  event.waitUntil(
    self.registration.showNotification(m.title, {
      body: m.body,
      tag: m.tag,
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      data: { url: m.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data && typeof event.notification.data.url === "string" ? event.notification.data.url : "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) return open.navigate(url).then((w) => (w || open).focus());
      return self.clients.openWindow(url);
    }),
  );
});
