-- Tracker links, pending creations, tracker accounts and one-time link codes (ADR 0012). Rows hold ids and
-- keys only, for the Jira, Linear and bridge providers alike: no ticket titles, descriptions, comments or person
-- names. The display name on a link code is the one exception, and it lives only as long as the code does.
-- allow_public and route_key are copied from the route that created the link (ADR 0012): the route's allowPublic
-- setting, and the route's identity (a key, not content). Every statement here is idempotent.
CREATE TABLE IF NOT EXISTS tracker_links (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('jira', 'linear', 'bridge')),
  external_id TEXT NOT NULL,
  external_key TEXT NOT NULL,
  external_url TEXT NOT NULL,
  github_kind TEXT NOT NULL CHECK (github_kind IN ('draft', 'issue', 'discussion')),
  owner_login TEXT NOT NULL,
  repository TEXT,
  content_node_id TEXT,
  item_node_id TEXT,
  project_node_id TEXT,
  sync_status BOOLEAN NOT NULL DEFAULT false,
  allow_public BOOLEAN NOT NULL DEFAULT false,
  route_key TEXT,
  last_category TEXT CHECK (last_category IN ('todo', 'in_progress', 'done')),
  created_by BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);
CREATE INDEX IF NOT EXISTS tracker_links_content ON tracker_links (content_node_id);
CREATE INDEX IF NOT EXISTS tracker_links_item ON tracker_links (item_node_id);
CREATE INDEX IF NOT EXISTS tracker_links_project ON tracker_links (project_node_id);
CREATE TABLE IF NOT EXISTS tracker_pending (
  provider TEXT NOT NULL CHECK (provider IN ('jira', 'linear', 'bridge')),
  external_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, external_id)
);
CREATE INDEX IF NOT EXISTS tracker_pending_account ON tracker_pending (provider, account_id);
CREATE TABLE IF NOT EXISTS tracker_accounts (
  provider TEXT NOT NULL CHECK (provider IN ('jira', 'linear', 'bridge')),
  external_account_id TEXT NOT NULL,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, external_account_id)
);
CREATE INDEX IF NOT EXISTS tracker_accounts_github ON tracker_accounts (github_id);
CREATE TABLE IF NOT EXISTS tracker_link_codes (
  code TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('jira', 'linear', 'bridge')),
  external_account_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
