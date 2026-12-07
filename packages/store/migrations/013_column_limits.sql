-- Work-in-progress limits on board columns. A column is one option of a single-select field (Status, or another
-- field the board is grouped by). GitHub Projects has no such setting, so open.project keeps it, with ids only:
-- no titles or option names. Setting one needs write access to the project, checked with GitHub each time.
-- Every statement here is idempotent.
CREATE TABLE IF NOT EXISTS project_column_limits (
  project_node_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  option_id TEXT NOT NULL,
  wip_limit INTEGER NOT NULL CHECK (wip_limit BETWEEN 1 AND 999),
  set_by BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_node_id, field_id, option_id)
);
