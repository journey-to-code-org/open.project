import { readFileSync } from "node:fs";

export interface Config {
  port: number;
  publicUrl: string;
  webUrl: string;
  sessionSecret: string;
  tokenEncryptionKey: string;
  databaseUrl: string | null;
  github: {
    appId: string;
    privateKey: string;
    clientId: string;
    clientSecret: string;
    webhookSecret: string;
  };
  discord: { token: string; applicationId: string } | null;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
  const privateKey = keyPath ? readFileSync(keyPath, "utf8") : required(env, "GITHUB_APP_PRIVATE_KEY").replace(/\\n/g, "\n");
  const publicUrl = (env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, "");
  return {
    port: Number(env.PORT ?? 3000),
    publicUrl,
    webUrl: (env.WEB_URL ?? publicUrl).replace(/\/$/, ""),
    sessionSecret: required(env, "SESSION_SECRET"),
    tokenEncryptionKey: required(env, "TOKEN_ENCRYPTION_KEY"),
    databaseUrl: env.DATABASE_URL?.trim() || null,
    github: {
      appId: required(env, "GITHUB_APP_ID"),
      privateKey,
      clientId: required(env, "GITHUB_APP_CLIENT_ID"),
      clientSecret: required(env, "GITHUB_APP_CLIENT_SECRET"),
      webhookSecret: required(env, "GITHUB_WEBHOOK_SECRET"),
    },
    discord: env.DISCORD_TOKEN?.trim()
      ? { token: env.DISCORD_TOKEN.trim(), applicationId: required(env, "DISCORD_APPLICATION_ID") }
      : null,
  };
}
