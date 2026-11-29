CREATE TABLE IF NOT EXISTS discussion_issue_links (
  discussion_node_id TEXT PRIMARY KEY,
  issue_node_id TEXT NOT NULL UNIQUE,
  linked_by BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
