-- Personal push notifications (ADR 0015). A device is one browser's Web Push subscription. Its endpoint and keys can
-- send notifications to that browser, so they are sealed like tokens (ADR 0010); the endpoint's hash keeps one row per
-- browser. Preferences say which kinds of notification a person wants. No titles, logins or message text are stored.
-- Every statement here is idempotent.
CREATE TABLE IF NOT EXISTS push_devices (
  id TEXT PRIMARY KEY,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  endpoint_hash TEXT NOT NULL UNIQUE,
  subscription_sealed TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS push_devices_github ON push_devices (github_id);

CREATE TABLE IF NOT EXISTS push_preferences (
  github_id BIGINT PRIMARY KEY REFERENCES github_users (github_id) ON DELETE CASCADE,
  review_requested BOOLEAN NOT NULL DEFAULT true,
  assigned BOOLEAN NOT NULL DEFAULT true,
  mentioned BOOLEAN NOT NULL DEFAULT true
);

-- Mentions are matched to open.project's users by login, ignoring case.
CREATE INDEX IF NOT EXISTS github_users_login_lower ON github_users (lower(login));
