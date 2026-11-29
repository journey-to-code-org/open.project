CREATE TABLE IF NOT EXISTS discord_channel_repos (
  channel_id TEXT NOT NULL,
  repository_full_name TEXT NOT NULL,
  repository_node_id TEXT NOT NULL,
  default_category_id TEXT,
  linked_by BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, repository_full_name)
);
CREATE INDEX IF NOT EXISTS discord_channel_repos_repo ON discord_channel_repos (repository_node_id);
CREATE TABLE IF NOT EXISTS discord_schedules (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('standup', 'report')),
  local_time TEXT NOT NULL CHECK (local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  timezone TEXT NOT NULL,
  created_by BIGINT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  next_run_at TIMESTAMPTZ NOT NULL,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discord_schedules_due ON discord_schedules (enabled, next_run_at);
-- Added beyond section 6.1: a schedule disabled because its creator unlinked Discord needs a reason (D22).
ALTER TABLE discord_schedules ADD COLUMN IF NOT EXISTS disabled_reason TEXT;
ALTER TABLE discord_channel_projects ADD COLUMN IF NOT EXISTS titles_disabled BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS failure_count INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS owner_notice_pending BOOLEAN NOT NULL DEFAULT false;
