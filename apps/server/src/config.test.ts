import { describe, expect, it } from "vitest";
import { appSlug, loadConfig, pushConfig } from "./config";

const base = {
  SESSION_SECRET: "s".repeat(32),
  TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
  GITHUB_APP_ID: "1",
  GITHUB_APP_PRIVATE_KEY: "line1\\nline2",
  GITHUB_APP_CLIENT_ID: "cid",
  GITHUB_APP_CLIENT_SECRET: "csec",
  GITHUB_WEBHOOK_SECRET: "whsec",
};

describe("loadConfig", () => {
  it("names the missing variable", () => {
    const { SESSION_SECRET: _omit, ...env } = base;
    expect(() => loadConfig(env)).toThrow("Missing required env var SESSION_SECRET");
  });

  it("applies the operational defaults (DESIGN.md 6.3 and 9 D29)", () => {
    const c = loadConfig(base);
    expect(c.reconcileIntervalHours).toBe(6);
    expect(c.deliveryRetentionDays).toBe(14);
    expect(c.outboxMaxAttempts).toBe(8);
    expect(c.tokenEncryptionKeyPrevious).toBeNull();
    expect(c.databaseUrl).toBeNull();
  });

  it("reads the previous token key for rotation (DESIGN.md 2.10)", () => {
    expect(loadConfig({ ...base, TOKEN_ENCRYPTION_KEY_PREVIOUS: "cd".repeat(32) }).tokenEncryptionKeyPrevious).toBe("cd".repeat(32));
  });

  it("turns escaped newlines in the App private key into real ones", () => {
    expect(loadConfig(base).github.privateKey).toBe("line1\nline2");
  });

  it("requires DATABASE_URL in production", () => {
    expect(() => loadConfig({ ...base, NODE_ENV: "production" })).toThrow("DATABASE_URL is required when NODE_ENV is production");
    expect(
      loadConfig({ ...base, NODE_ENV: "production", DATABASE_URL: "postgres://db", PUBLIC_URL: "https://op.example.test" }).databaseUrl,
    ).toBe("postgres://db");
  });

  it("needs a session secret of at least 32 characters, counted after trimming, and never repeats it in the error", () => {
    expect(() => loadConfig({ ...base, SESSION_SECRET: "s".repeat(31) })).toThrow(
      "SESSION_SECRET must be at least 32 characters (run: openssl rand -hex 32)",
    );
    expect(() => loadConfig({ ...base, SESSION_SECRET: `  ${"s".repeat(31)}  ` })).toThrow("SESSION_SECRET must be at least 32 characters");
    let message = "";
    try {
      loadConfig({ ...base, SESSION_SECRET: "short-but-secret" });
    } catch (err) {
      message = err instanceof Error ? err.message : "";
    }
    expect(message).toContain("SESSION_SECRET must be at least 32 characters");
    expect(message).not.toContain("short-but-secret");
    expect(loadConfig({ ...base, SESSION_SECRET: "s".repeat(32) }).sessionSecret).toBe("s".repeat(32));
  });

  it("refuses a localhost or 127.0.0.1 PUBLIC_URL in production, and allows it in development", () => {
    const production = { ...base, NODE_ENV: "production", DATABASE_URL: "postgres://db" };
    expect(() => loadConfig({ ...production, PUBLIC_URL: "http://localhost:3000" })).toThrow("PUBLIC_URL must not be localhost in production");
    expect(() => loadConfig({ ...production, PUBLIC_URL: "https://127.0.0.1:3000" })).toThrow("PUBLIC_URL must not be localhost in production");
    // The default PUBLIC_URL is localhost, so production must set its own.
    expect(() => loadConfig(production)).toThrow("PUBLIC_URL must not be localhost in production");
    expect(() => loadConfig({ ...base, PUBLIC_URL: "http://localhost:3000" })).not.toThrow();
    expect(() => loadConfig({ ...base, NODE_ENV: "development", PUBLIC_URL: "http://127.0.0.1:3000" })).not.toThrow();
  });

  it("refuses a non-positive or non-numeric interval or retention", () => {
    expect(() => loadConfig({ ...base, RECONCILE_INTERVAL_HOURS: "0" })).toThrow("RECONCILE_INTERVAL_HOURS must be a positive number");
    expect(() => loadConfig({ ...base, DELIVERY_RETENTION_DAYS: "soon" })).toThrow("DELIVERY_RETENTION_DAYS must be a positive number");
    expect(loadConfig({ ...base, RECONCILE_INTERVAL_HOURS: "2" }).reconcileIntervalHours).toBe(2);
  });

  it("refuses a reconcile interval longer than Node's timer limit (it would run every 1 ms)", () => {
    expect(() => loadConfig({ ...base, RECONCILE_INTERVAL_HOURS: "720" })).toThrow("RECONCILE_INTERVAL_HOURS must be at most 596");
    expect(() => loadConfig({ ...base, RECONCILE_INTERVAL_HOURS: "597" })).toThrow();
    expect(loadConfig({ ...base, RECONCILE_INTERVAL_HOURS: "596" }).reconcileIntervalHours).toBe(596);
  });

  it("a malformed REPO_GATES fails at boot instead of falling open (rule 28)", () => {
    expect(() => loadConfig({ ...base, REPO_GATES: "{not json" })).toThrow();
  });
});

describe("loadConfig tracker settings (ADR 0012)", () => {
  const jira = {
    JIRA_BASE_URL: "https://acme.atlassian.net/",
    JIRA_EMAIL: "bot@example.test",
    JIRA_API_TOKEN: "jira-token",
    JIRA_WEBHOOK_SECRET: "jira-secret",
  };

  it("leaves every tracker off, with no routes, when nothing is set", () => {
    expect(loadConfig(base).tracker).toEqual({ jira: null, linear: null, bridge: null, oauth: { jira: null, linear: null }, routes: [] });
  });

  const bridge = {
    BRIDGE_SECRET: "bridge-secret",
    BRIDGE_OUTBOUND_URL: "https://hooks.example.com/open-project/abc",
  };

  it("names the missing variable when only the bridge secret is set", () => {
    expect(() => loadConfig({ ...base, BRIDGE_SECRET: "bridge-secret" })).toThrow("Missing required env var BRIDGE_OUTBOUND_URL");
  });

  it("names the missing variable when only the bridge outbound URL is set", () => {
    expect(() => loadConfig({ ...base, BRIDGE_OUTBOUND_URL: bridge.BRIDGE_OUTBOUND_URL })).toThrow("Missing required env var BRIDGE_SECRET");
  });

  it("builds the bridge settings from both variables, with the URL trimmed", () => {
    expect(loadConfig({ ...base, BRIDGE_SECRET: "bridge-secret", BRIDGE_OUTBOUND_URL: ` ${bridge.BRIDGE_OUTBOUND_URL} ` }).tracker.bridge).toEqual({
      secret: "bridge-secret",
      outboundUrl: bridge.BRIDGE_OUTBOUND_URL,
    });
  });

  it("requires an https outbound URL, except http on localhost or 127.0.0.1 for tests, and never repeats the URL", () => {
    expect(() => loadConfig({ ...base, ...bridge, BRIDGE_OUTBOUND_URL: "http://hooks.example.com/open-project" })).toThrow(
      "BRIDGE_OUTBOUND_URL must be an https URL",
    );
    let message = "";
    try {
      loadConfig({ ...base, ...bridge, BRIDGE_OUTBOUND_URL: "http://hooks.example.com/secret-path" });
    } catch (err) {
      message = err instanceof Error ? err.message : "";
    }
    expect(message).not.toContain("hooks.example.com");
    expect(loadConfig({ ...base, ...bridge, BRIDGE_OUTBOUND_URL: "http://localhost:8787/hook" }).tracker.bridge?.outboundUrl).toBe(
      "http://localhost:8787/hook",
    );
    expect(loadConfig({ ...base, ...bridge, BRIDGE_OUTBOUND_URL: "http://127.0.0.1:9/hook" }).tracker.bridge).not.toBeNull();
  });

  it("refuses a bridge route until the bridge is set up, and loads it once it is", () => {
    const bridgeRoute = JSON.stringify([
      { provider: "bridge", project: "ops-board", kind: "issue", repository: "acme/widgets", issueTypes: ["Task"] },
    ]);
    expect(() => loadConfig({ ...base, TRACKER_ROUTES: bridgeRoute })).toThrow("TRACKER_ROUTES[0]: bridge is not configured");
    const ok = loadConfig({ ...base, ...bridge, TRACKER_ROUTES: bridgeRoute });
    expect(ok.tracker.routes).toEqual([
      expect.objectContaining({ provider: "bridge", project: "OPS-BOARD", issueTypes: ["Task"] }),
    ]);
  });

  it("names the missing variable of a half-configured Jira", () => {
    const { JIRA_EMAIL: _omit, ...partial } = jira;
    expect(() => loadConfig({ ...base, ...partial })).toThrow("Missing required env var JIRA_EMAIL");
  });

  it("builds the Jira settings from its variables, without a trailing slash on the base URL", () => {
    const c = loadConfig({ ...base, ...jira, JIRA_ACCOUNT_ID: " 5b10ac8d " });
    expect(c.tracker.jira).toEqual({
      baseUrl: "https://acme.atlassian.net",
      email: "bot@example.test",
      apiToken: "jira-token",
      webhookSecret: "jira-secret",
      accountId: "5b10ac8d",
    });
    expect(loadConfig({ ...base, ...jira }).tracker.jira?.accountId).toBeNull();
  });

  it("builds the Linear settings from its API key, which also needs its webhook secret", () => {
    expect(loadConfig({ ...base, LINEAR_API_KEY: "lin_api_key", LINEAR_WEBHOOK_SECRET: "linear-secret" }).tracker.linear).toEqual({
      apiKey: "lin_api_key",
      webhookSecret: "linear-secret",
    });
    expect(() => loadConfig({ ...base, LINEAR_API_KEY: "lin_api_key" })).toThrow("Missing required env var LINEAR_WEBHOOK_SECRET");
  });

  it("refuses a Linear route when no Linear key is set (default-deny)", () => {
    const linearRoute = JSON.stringify([
      {
        provider: "linear",
        project: "ENG",
        kind: "issue",
        repository: "acme/web",
        githubProject: null,
        initialStatus: null,
        discussionCategory: null,
        requireLabel: null,
        issueTypes: null,
        allowPublic: false,
        syncStatus: false,
      },
    ]);
    expect(() => loadConfig({ ...base, ...jira, TRACKER_ROUTES: linearRoute })).toThrow();
    // The same route loads once its provider is set up, so the refusal above is about the provider alone.
    const ok = loadConfig({ ...base, ...jira, LINEAR_API_KEY: "lin_api_key", LINEAR_WEBHOOK_SECRET: "s", TRACKER_ROUTES: linearRoute });
    expect(ok.tracker.routes).toHaveLength(1);
  });
});

describe("loopback hosts are localhost, [::1] and every 127.x.x.x address (R5-loopback)", () => {
  const production = { ...base, NODE_ENV: "production", DATABASE_URL: "postgres://db" };
  const signIn = { ATLASSIAN_CLIENT_ID: "atl-client", ATLASSIAN_CLIENT_SECRET: "atl-secret" };

  it("refuses an IPv6 or 127.x.x.x PUBLIC_URL in production", () => {
    expect(() => loadConfig({ ...production, PUBLIC_URL: "http://[::1]:3000" })).toThrow("PUBLIC_URL must not be localhost in production");
    expect(() => loadConfig({ ...production, PUBLIC_URL: "https://127.0.0.2:3000" })).toThrow("PUBLIC_URL must not be localhost in production");
  });

  it("accepts an IPv6 or 127.x.x.x PUBLIC_URL in development, and for the tracker sign-in", () => {
    expect(() => loadConfig({ ...base, NODE_ENV: "development", PUBLIC_URL: "http://127.0.0.2:3000" })).not.toThrow();
    expect(() => loadConfig({ ...base, ...signIn, PUBLIC_URL: "http://127.0.0.2:3000" })).not.toThrow();
    expect(() => loadConfig({ ...base, ...signIn, PUBLIC_URL: "http://[::1]:3000" })).not.toThrow();
  });

  it("does not take a hostname that merely starts with 127. for loopback", () => {
    expect(() => loadConfig({ ...base, ...signIn, PUBLIC_URL: "http://127.0.0.2.example.test:3000" })).toThrow("PUBLIC_URL must be an https URL");
  });
});

describe("loadConfig tracker sign-in needs an https public URL (the redirect goes there)", () => {
  const signIn = { ATLASSIAN_CLIENT_ID: "atl-client", ATLASSIAN_CLIENT_SECRET: "atl-secret" };

  it("refuses a plain-http PUBLIC_URL on a real host once a sign-in client is set", () => {
    expect(() => loadConfig({ ...base, ...signIn, PUBLIC_URL: "http://op.example.test" })).toThrow("PUBLIC_URL must be an https URL");
  });

  it("accepts https, and http on localhost or 127.0.0.1 for development", () => {
    expect(() => loadConfig({ ...base, ...signIn, PUBLIC_URL: "https://op.example.test" })).not.toThrow();
    expect(() => loadConfig({ ...base, ...signIn, PUBLIC_URL: "http://localhost:3000" })).not.toThrow();
    expect(() => loadConfig({ ...base, ...signIn, PUBLIC_URL: "http://127.0.0.1:3000" })).not.toThrow();
  });

  it("does not care about PUBLIC_URL when no sign-in client is set", () => {
    expect(() => loadConfig({ ...base, PUBLIC_URL: "http://op.example.test" })).not.toThrow();
  });
});

describe("loadConfig tracker variable groups (all-or-nothing)", () => {
  const jiraAll = {
    JIRA_BASE_URL: "https://acme.atlassian.net",
    JIRA_EMAIL: "bot@example.test",
    JIRA_API_TOKEN: "jira-token",
    JIRA_WEBHOOK_SECRET: "jira-secret",
  };
  const atlassian = { ATLASSIAN_CLIENT_ID: "atl-client", ATLASSIAN_CLIENT_SECRET: "atl-secret" };
  const linearSignIn = { LINEAR_CLIENT_ID: "lin-client", LINEAR_CLIENT_SECRET: "lin-secret" };

  it("turns Atlassian sign-in on only when both of its client variables are set", () => {
    expect(loadConfig({ ...base, ...atlassian }).tracker.oauth).toEqual({
      jira: { clientId: "atl-client", clientSecret: "atl-secret" },
      linear: null,
    });
    expect(() => loadConfig({ ...base, ATLASSIAN_CLIENT_ID: "atl-client" })).toThrow("Missing required env var ATLASSIAN_CLIENT_SECRET");
    expect(() => loadConfig({ ...base, ATLASSIAN_CLIENT_SECRET: "atl-secret" })).toThrow("Missing required env var ATLASSIAN_CLIENT_ID");
  });

  it("turns Linear sign-in on only when both of its client variables are set", () => {
    expect(loadConfig({ ...base, ...linearSignIn }).tracker.oauth).toEqual({
      jira: null,
      linear: { clientId: "lin-client", clientSecret: "lin-secret" },
    });
    expect(() => loadConfig({ ...base, LINEAR_CLIENT_ID: "lin-client" })).toThrow("Missing required env var LINEAR_CLIENT_SECRET");
    expect(() => loadConfig({ ...base, LINEAR_CLIENT_SECRET: "lin-secret" })).toThrow("Missing required env var LINEAR_CLIENT_ID");
  });

  it("needs all four Jira variables once any one is set, so JIRA_BASE_URL alone no longer turns Jira on", () => {
    expect(() => loadConfig({ ...base, JIRA_BASE_URL: jiraAll.JIRA_BASE_URL })).toThrow("Missing required env var JIRA_EMAIL");
    expect(() => loadConfig({ ...base, JIRA_API_TOKEN: jiraAll.JIRA_API_TOKEN })).toThrow("Missing required env var JIRA_BASE_URL");
    expect(() => loadConfig({ ...base, JIRA_WEBHOOK_SECRET: jiraAll.JIRA_WEBHOOK_SECRET })).toThrow("Missing required env var JIRA_BASE_URL");
    const { JIRA_WEBHOOK_SECRET: _omit, ...threeOfFour } = jiraAll;
    expect(() => loadConfig({ ...base, ...threeOfFour })).toThrow("Missing required env var JIRA_WEBHOOK_SECRET");
    expect(loadConfig({ ...base, ...jiraAll }).tracker.jira).toMatchObject({ baseUrl: "https://acme.atlassian.net", apiToken: "jira-token" });
  });

  it("needs both Linear variables once one is set", () => {
    expect(() => loadConfig({ ...base, LINEAR_WEBHOOK_SECRET: "linear-secret" })).toThrow("Missing required env var LINEAR_API_KEY");
    expect(() => loadConfig({ ...base, LINEAR_API_KEY: "lin_api_key" })).toThrow("Missing required env var LINEAR_WEBHOOK_SECRET");
  });

  it("gives null for every group when nothing is set, and treats a blank variable as unset", () => {
    const c = loadConfig({ ...base, JIRA_BASE_URL: "   ", ATLASSIAN_CLIENT_ID: "", LINEAR_API_KEY: " " });
    expect(c.tracker.jira).toBeNull();
    expect(c.tracker.linear).toBeNull();
    expect(c.tracker.oauth).toEqual({ jira: null, linear: null });
  });

  it("builds every group when all of its variables are set", () => {
    const c = loadConfig({
      ...base,
      ...jiraAll,
      ...atlassian,
      ...linearSignIn,
      LINEAR_API_KEY: "lin_api_key",
      LINEAR_WEBHOOK_SECRET: "linear-secret",
    });
    expect(c.tracker.linear).toEqual({ apiKey: "lin_api_key", webhookSecret: "linear-secret" });
    expect(c.tracker.oauth).toEqual({
      jira: { clientId: "atl-client", clientSecret: "atl-secret" },
      linear: { clientId: "lin-client", clientSecret: "lin-secret" },
    });
  });
});

describe("pushConfig (ADR 0015)", () => {
  const keys = { VAPID_PUBLIC_KEY: "B".repeat(87), VAPID_PRIVATE_KEY: "k".repeat(43), VAPID_SUBJECT: "mailto:ops@example.com" };
  it("is off with none of the three, and on with all three", () => {
    expect(pushConfig({})).toBeNull();
    expect(pushConfig(keys)).toEqual({ publicKey: keys.VAPID_PUBLIC_KEY, privateKey: keys.VAPID_PRIVATE_KEY, subject: "mailto:ops@example.com" });
    expect(pushConfig({ ...keys, VAPID_SUBJECT: "https://op.example" })?.subject).toBe("https://op.example");
  });
  it("refuses some but not all, malformed keys, and a subject that is not mailto: or https:", () => {
    expect(() => pushConfig({ VAPID_PUBLIC_KEY: keys.VAPID_PUBLIC_KEY })).toThrow(/together/);
    expect(() => pushConfig({ ...keys, VAPID_PUBLIC_KEY: "short" })).toThrow(/VAPID_PUBLIC_KEY/);
    expect(() => pushConfig({ ...keys, VAPID_PRIVATE_KEY: "k".repeat(44) })).toThrow(/VAPID_PRIVATE_KEY/);
    expect(() => pushConfig({ ...keys, VAPID_SUBJECT: "http://op.example" })).toThrow(/VAPID_SUBJECT/);
  });
});

describe("appSlug (setup checklist)", () => {
  it("is optional, and must look like a GitHub App's URL name", () => {
    expect(appSlug(undefined)).toBeNull();
    expect(appSlug(" open-project ")).toBe("open-project");
    expect(() => appSlug("Open Project")).toThrow(/GITHUB_APP_SLUG/);
    expect(() => appSlug("-bad")).toThrow(/GITHUB_APP_SLUG/);
  });
});
