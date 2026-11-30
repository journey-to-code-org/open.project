-- Calendar feeds (the calendar contract): a person's personal iCalendar subscription, a bearer link to a read-only feed of
-- milestone and iteration dates. Only the SHA-256 of the token is stored, in token_hash, never the token. A revoked feed
-- keeps its row and gets revoked_at. Rows hold ids, labels and repository and board references only: never GitHub content.
-- Every statement here is idempotent.
CREATE TABLE IF NOT EXISTS calendar_feeds (
  id TEXT PRIMARY KEY,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  repos TEXT[] NOT NULL DEFAULT '{}',
  boards TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS calendar_feeds_github ON calendar_feeds (github_id);
