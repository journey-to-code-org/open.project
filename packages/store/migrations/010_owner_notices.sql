-- Owner notices (DESIGN.md 2.4, 3.9): something that broke for a person's channel mapping, which they must see
-- once. Rows hold ids and kinds only: no channel names, titles or messages. Every statement here is idempotent.
CREATE TABLE IF NOT EXISTS owner_notices (
  id BIGSERIAL PRIMARY KEY,
  github_id BIGINT NOT NULL REFERENCES github_users (github_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('discord-unmapped', 'discord-titles-off', 'chat-titles-off')),
  subject_id TEXT NOT NULL,
  project_node_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS owner_notices_github ON owner_notices (github_id);
