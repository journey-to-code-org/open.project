-- open.project application database.
-- Holds identities, mappings and sync metadata ONLY. GitHub owns all project data (ADR 0001).

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_received_at ON webhook_deliveries (received_at);

CREATE TABLE IF NOT EXISTS github_users (
  github_id BIGINT PRIMARY KEY,
  login TEXT NOT NULL,
  -- AES-256-GCM sealed JSON of GitHubTokens
  tokens_sealed TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS discord_link_codes (
  code TEXT PRIMARY KEY,
  discord_user_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS discord_links (
  discord_user_id TEXT PRIMARY KEY,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS discord_channel_projects (
  channel_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  owner_login TEXT NOT NULL,
  installation_id BIGINT,
  linked_by BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS discord_channel_projects_project ON discord_channel_projects (project_id);
