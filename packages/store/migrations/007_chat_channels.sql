CREATE TABLE IF NOT EXISTS chat_channel_projects (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'teams')),
  project_node_id TEXT NOT NULL,
  owner_login TEXT NOT NULL,
  installation_id BIGINT,
  webhook_url_sealed TEXT NOT NULL,
  linked_by BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_channel_projects_project ON chat_channel_projects (project_node_id);
ALTER TABLE chat_channel_projects ADD COLUMN IF NOT EXISTS titles_disabled BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS failure_count INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS owner_notice_pending BOOLEAN NOT NULL DEFAULT false;
