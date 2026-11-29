CREATE TABLE IF NOT EXISTS automation_rules (
  id TEXT PRIMARY KEY,
  owner_login TEXT NOT NULL,
  project_node_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  definition JSONB NOT NULL,
  created_by BIGINT NOT NULL,
  disabled_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS automation_rules_project ON automation_rules (project_node_id);
CREATE INDEX IF NOT EXISTS automation_rules_owner ON automation_rules (owner_login);
CREATE TABLE IF NOT EXISTS automation_runs (
  id BIGSERIAL PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES automation_rules (id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped_loop', 'skipped_rate', 'skipped_noop', 'paused_reauth')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS automation_runs_rule_node ON automation_runs (rule_id, node_id, created_at);
CREATE INDEX IF NOT EXISTS automation_runs_created ON automation_runs (created_at);
