-- Inbound chat commands (D18): Slack slash commands and Teams outgoing webhooks act as the GitHub person linked to the
-- chat user, as Discord commands do (ADR 0003, ADR 0013). Rows hold ids only: no message text, titles or names.
-- external_user_id is namespaced by workspace: "<slack team id>:<slack user id>" or "<tenant id>:<aad object id>".
-- Every statement here is idempotent.

-- One-time codes made in the web app by a signed-in person, and typed into chat as "link <code>". The chat user who sends
-- the code is linked to the person who made it, and the code is spent. Only the code's hash is stored.
CREATE TABLE IF NOT EXISTS chat_link_codes (
  code TEXT PRIMARY KEY,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_link_codes_expires ON chat_link_codes (expires_at);

-- A chat user linked to a GitHub account. One GitHub account per chat user; unlinking deletes the row.
CREATE TABLE IF NOT EXISTS chat_identity_links (
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'teams')),
  external_user_id TEXT NOT NULL,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, external_user_id)
);
CREATE INDEX IF NOT EXISTS chat_identity_links_github ON chat_identity_links (github_id);

-- The project a chat channel's commands work on, set by a linked person who could read it.
CREATE TABLE IF NOT EXISTS chat_inbound_channels (
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'teams')),
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  project_node_id TEXT NOT NULL,
  owner_login TEXT NOT NULL,
  linked_by BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, workspace_id, channel_id)
);
CREATE INDEX IF NOT EXISTS chat_inbound_channels_linked_by ON chat_inbound_channels (linked_by);

-- A Teams outgoing webhook: its endpoint id is in the callback URL, and its security token (sealed, never returned)
-- verifies each request's HMAC. A row without a token answers nothing until the token is added.
CREATE TABLE IF NOT EXISTS teams_inbound_endpoints (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  secret_sealed TEXT,
  created_by BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS teams_inbound_endpoints_created_by ON teams_inbound_endpoints (created_by);
