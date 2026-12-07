import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@open-project/store";
import type { JobEventProcessor } from "@open-project/sync";
import { describe, expect, it } from "vitest";
import { buildApp, webCacheControl } from "./app";
import { LiveFeed } from "./live-feed";
import { createFakeGitHubPort } from "./testing/fake-github";

/** A built web app of its own: the files the installable app (PWA) needs, plus one hashed asset. */
function webDist(): string {
  const root = mkdtempSync(join(tmpdir(), "op-web-"));
  mkdirSync(join(root, "assets"));
  mkdirSync(join(root, "icons"));
  writeFileSync(join(root, "index.html"), "<!doctype html><title>open.project</title>");
  writeFileSync(join(root, "sw.js"), "self.addEventListener('fetch', () => {});");
  writeFileSync(join(root, "manifest.webmanifest"), JSON.stringify({ name: "open.project" }));
  writeFileSync(join(root, "offline.html"), "<!doctype html><title>Offline</title>");
  writeFileSync(join(root, "icons", "icon-192.png"), "png");
  writeFileSync(join(root, "assets", "index-abc123.js"), "console.log(1)");
  return root;
}

async function app() {
  return buildApp({
    store: new MemoryStore(),
    github: createFakeGitHubPort(),
    processor: {} as unknown as JobEventProcessor,
    feed: new LiveFeed({ access: { canRead: async () => true } as never }),
    sessionSecret: "s".repeat(32),
    webhookSecret: "w",
    webUrl: "http://localhost:5173",
    publicUrl: "http://localhost:3000",
    webDist: webDist(),
  });
}

describe("the web app's files (installable app)", () => {
  it("serves the service worker as JavaScript, revalidated on every load so a deploy reaches installed apps", async () => {
    const r = await (await app()).inject({ url: "/sw.js" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^(text|application)\/javascript/);
    expect(r.headers["cache-control"]).toBe("no-cache");
    // The same security policy as every response: same-origin workers and manifests only.
    expect(r.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it("serves the manifest with its own content type", async () => {
    const r = await (await app()).inject({ url: "/manifest.webmanifest" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("application/manifest+json; charset=utf-8");
    expect(r.headers["cache-control"]).toBe("no-cache");
  });

  it("caches content-hashed assets for a year, and revalidates the page, offline page and icons", async () => {
    const a = await app();
    expect((await a.inject({ url: "/assets/index-abc123.js" })).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect((await a.inject({ url: "/offline.html" })).headers["cache-control"]).toBe("no-cache");
    expect((await a.inject({ url: "/icons/icon-192.png" })).headers["cache-control"]).toBe("no-cache");
    const page = await a.inject({ url: "/" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["cache-control"]).toBe("no-cache");
  });

  it("still answers an unknown page with the app, and an unknown API route with 404", async () => {
    const a = await app();
    expect((await a.inject({ url: "/projects/acme/1" })).body).toContain("<title>open.project</title>");
    expect((await a.inject({ url: "/api/nope" })).statusCode).toBe(404);
  });
});

describe("webCacheControl", () => {
  it("is immutable only under /assets/, on any platform's paths", () => {
    expect(webCacheControl("/srv/web/dist/assets/index-abc.js")).toBe("public, max-age=31536000, immutable");
    expect(webCacheControl("C:\\\\srv\\\\dist\\\\assets\\\\index-abc.js")).toBe("public, max-age=31536000, immutable");
    expect(webCacheControl("/srv/web/dist/sw.js")).toBe("no-cache");
  });
});
