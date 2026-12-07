import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runStoreContract, type StoreHandle } from "./contract";
import { hashSecret, PostgresStore, TokenCipher } from "./index";

/**
 * Runs against TEST_DATABASE_URL only. Each store gets a fresh schema with every migration applied,
 * so tests never touch the public schema and can run in parallel with other databases.
 */
const url = process.env.TEST_DATABASE_URL;
const KEY = "cd".repeat(32);
const migrationsDir = fileURLToPath(new URL("../migrations/", import.meta.url));

async function listMigrations(): Promise<{ name: string; sql: string }[]> {
  const names = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(migrationsDir + name, "utf8") })));
}

/** Applies each file in its own transaction, as scripts/migrate.ts does. */
async function applyMigrations(client: pg.Client): Promise<void> {
  for (const m of await listMigrations()) {
    await client.query("BEGIN");
    try {
      await client.query(m.sql);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
}

async function openSchema(): Promise<{ schema: string; options: string }> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  const options = `-c search_path=${schema}`;
  const client = new pg.Client({ connectionString: url, options });
  await client.connect();
  try {
    await applyMigrations(client);
  } finally {
    await client.end();
  }
  return { schema, options };
}

async function dropSchema(schema: string): Promise<void> {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await admin.end();
  }
}

async function openStore(): Promise<StoreHandle & { query: (sql: string, params?: unknown[]) => Promise<pg.QueryResult> }> {
  const { schema, options } = await openSchema();
  const store = new PostgresStore(url!, new TokenCipher(KEY), { options });
  const query = async (sql: string, params: unknown[] = []) => {
    const client = new pg.Client({ connectionString: url, options });
    await client.connect();
    try {
      return await client.query(sql, params);
    } finally {
      await client.end();
    }
  };
  return { store, query, dispose: () => dropSchema(schema) };
}

describe.skipIf(!url)("PostgresStore (TEST_DATABASE_URL)", () => {
  const handles: { store: PostgresStore; dispose: () => Promise<void> }[] = [];
  afterEach(async () => {
    for (const h of handles.splice(0)) {
      await h.store.close().catch(() => undefined);
      await h.dispose();
    }
    vi.restoreAllMocks();
  });

  runStoreContract("PostgresStore", () => openStore());

  async function store(): Promise<Awaited<ReturnType<typeof openStore>>> {
    const h = await openStore();
    handles.push({ store: h.store as PostgresStore, dispose: h.dispose! });
    return h;
  }

  it("migrations apply twice without error (idempotent files)", async () => {
    const { schema, options } = await openSchema();
    const client = new pg.Client({ connectionString: url, options });
    await client.connect();
    try {
      await applyMigrations(client);
    } finally {
      await client.end();
      await dropSchema(schema);
    }
  });

  it("enqueue is all or nothing: a failing job insert leaves no delivery row behind", async () => {
    const h = await store();
    const bad = {
      deliveryId: "bad-1",
      kind: "issues",
      subject: "issue" as const,
      action: "opened",
      installationId: "not-a-number" as unknown as number,
      owner: "acme",
      nodeId: null,
      projectNodeId: null,
      contentNodeId: null,
      repositoryNodeId: null,
      headSha: null,
    };
    await expect(h.store.enqueueEvent({ deliveryId: "bad-1", eventName: "issues", event: bad, sinks: ["live-feed"], now: Date.now() })).rejects.toThrow();
    expect((await h.query("SELECT count(*)::int AS n FROM webhook_deliveries WHERE delivery_id = 'bad-1'")).rows[0].n).toBe(0);
    // The same delivery is accepted once the bad input is fixed, because nothing was recorded.
    const good = { ...bad, installationId: 1 };
    expect(await h.store.enqueueEvent({ deliveryId: "bad-1", eventName: "issues", event: good, sinks: ["live-feed"], now: Date.now() })).toBe(true);
  });

  it("concurrent claims never hand out the same job", async () => {
    const h = await store();
    const T = Date.now();
    const sinks = Array.from({ length: 8 }, (_, i) => `sink-${i}`);
    await h.store.enqueueEvent({
      deliveryId: "d-many",
      eventName: "push",
      event: { deliveryId: "d-many", kind: "push", subject: "push", action: "", installationId: null, owner: null, nodeId: null, projectNodeId: null, contentNodeId: null, repositoryNodeId: null, headSha: null },
      sinks,
      now: T,
    });
    const [a, b] = await Promise.all([
      h.store.claimJobs({ limit: 5, now: T, leaseMs: 60_000 }),
      h.store.claimJobs({ limit: 5, now: T, leaseMs: 60_000 }),
    ]);
    const ids = [...a, ...b].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(8);
  });

  it("last_error is capped at 500 characters", async () => {
    const h = await store();
    const T = Date.now();
    await h.store.enqueueEvent({
      deliveryId: "d-err",
      eventName: "push",
      event: { deliveryId: "d-err", kind: "push", subject: "push", action: "", installationId: null, owner: null, nodeId: null, projectNodeId: null, contentNodeId: null, repositoryNodeId: null, headSha: null },
      sinks: ["live-feed"],
      now: T,
    });
    const [job] = await h.store.claimJobs({ limit: 1, now: T, leaseMs: 60_000 });
    await h.store.failJob(job!.id, { error: "x".repeat(1000), nextAttemptAt: T, dead: false });
    const row = (await h.query("SELECT length(last_error) AS n FROM outbox_jobs WHERE id = $1", [job!.id])).rows[0];
    expect(row.n).toBe(500);
  });

  it("sessions and link codes are stored as SHA-256 of the raw value", async () => {
    const h = await store();
    await h.store.upsertUser({ githubId: 7, login: "octo", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
    const sid = await h.store.createSession(7, 60_000);
    const code = await h.store.createLinkCode("discord-1", 60_000);
    const sessionRows = (await h.query("SELECT session_id FROM sessions")).rows.map((r) => r.session_id);
    const codeRows = (await h.query("SELECT code FROM discord_link_codes")).rows.map((r) => r.code);
    expect(sessionRows).toEqual([hashSecret(sid)]);
    expect(codeRows).toEqual([hashSecret(code)]);
    expect(sessionRows).not.toContain(sid);
  });

  it("tracker link codes are stored as SHA-256 of the raw code (ADR 0012)", async () => {
    const h = await store();
    const code = await h.store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acct-1", displayName: "Test Person" }, 60_000);
    const rows = (await h.query("SELECT code FROM tracker_link_codes")).rows;
    expect(rows.map((r) => r.code)).toEqual([hashSecret(code)]);
    expect(rows.map((r) => r.code)).not.toContain(code);
  });

  it("GitHub tokens are sealed in the database, not stored as plain text", async () => {
    const h = await store();
    await h.store.upsertUser({ githubId: 7, login: "octo", tokens: { accessToken: "ghu_PLAINTOKEN", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
    const sealed = (await h.query("SELECT tokens_sealed FROM github_users WHERE github_id = 7")).rows[0].tokens_sealed as string;
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(sealed).not.toContain("ghu_PLAINTOKEN");
    expect((await h.store.getUser(7))?.tokens.accessToken).toBe("ghu_PLAINTOKEN");
  });

  it("push endpoints and keys are sealed in the database, and only the endpoint's hash is in the clear", async () => {
    const h = await store();
    await h.store.upsertUser({ githubId: 7, login: "octo", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
    await h.store.addPushDevice({ githubId: 7, endpoint: "https://fcm.googleapis.com/fcm/send/SECRET-ENDPOINT", keys: { p256dh: "SECRETKEY", auth: "SECRETAUTH" }, label: "Chrome" });
    const row = JSON.stringify((await h.query("SELECT * FROM push_devices")).rows);
    expect(row).not.toContain("SECRET");
    expect((await h.store.pushTargets(7))[0]?.endpoint).toContain("SECRET-ENDPOINT");
  });

  it("unlinking removes the linker's Discord project mappings and keeps other people's", async () => {
    const h = await store();
    await h.store.upsertUser({ githubId: 7, login: "octo", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
    await h.store.linkDiscord("d9", 7);
    await h.store.setChannelProject({ channelId: "mine", guildId: "g", projectId: "P", owner: "acme", installationId: null, linkedBy: 7 });
    await h.store.setChannelProject({ channelId: "theirs", guildId: "g", projectId: "P", owner: "acme", installationId: null, linkedBy: 8 });
    await h.store.setChannelFlags({ kind: "discord", id: "mine", titlesDisabled: false, failureCount: 2, ownerNoticePending: true });
    await h.store.unlinkDiscord("d9");
    const rows = (await h.query("SELECT channel_id, titles_disabled, failure_count, owner_notice_pending FROM discord_channel_projects ORDER BY channel_id")).rows;
    expect(rows).toEqual([{ channel_id: "theirs", titles_disabled: false, failure_count: 0, owner_notice_pending: false }]);
  });

  it("chat flags are written to the chat table", async () => {
    const h = await store();
    await h.store.setChatChannel({ id: "chat-1", platform: "teams", projectNodeId: "P", owner: "acme", installationId: null, webhookUrlSealed: "v1:X", linkedBy: 7, createdAt: Date.now() });
    await h.store.setChannelFlags({ kind: "chat", id: "chat-1", titlesDisabled: true, failureCount: 3, ownerNoticePending: false });
    const row = (await h.query("SELECT titles_disabled, failure_count, owner_notice_pending FROM chat_channel_projects WHERE id = 'chat-1'")).rows[0];
    expect(row).toEqual({ titles_disabled: true, failure_count: 3, owner_notice_pending: false });
  });

  it("a pool error with a listener is logged and does not throw", async () => {
    const h = await store();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = (h.store as unknown as { pool: pg.Pool }).pool;
    expect(() => pool.emit("error", new Error("idle client was reset"))).not.toThrow();
    expect(log).toHaveBeenCalledWith("postgres pool error: idle client was reset");
  });

  it("prune reports zero counts on an empty database", async () => {
    const h = await store();
    expect(await h.store.prune({ now: Date.now(), deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 })).toEqual({
      doneJobs: 0,
      deadJobs: 0,
      deliveries: 0,
      sessions: 0,
      linkCodes: 0,
      runs: 0,
      trackerPending: 0,
      trackerLinkCodes: 0,
    });
  });
});
