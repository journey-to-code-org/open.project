-- Transactional outbox (DESIGN.md 2.1, 6.1). Job rows hold ids and kind only: no titles, bodies,
-- URLs, actor logins or repository names (rule 4). Every statement here is idempotent.
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS event_name TEXT;

CREATE TABLE IF NOT EXISTS outbox_jobs (
  id BIGSERIAL PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES webhook_deliveries (delivery_id) ON DELETE CASCADE,
  sink TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  action TEXT NOT NULL,
  node_id TEXT,
  project_node_id TEXT,
  content_node_id TEXT,
  repository_node_id TEXT,
  owner_login TEXT,
  installation_id BIGINT,
  head_sha TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'dead')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (delivery_id, sink)
);
CREATE INDEX IF NOT EXISTS outbox_jobs_due ON outbox_jobs (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS sync_watermarks (
  scope TEXT PRIMARY KEY,
  cursor TEXT,
  last_reconciled_at TIMESTAMPTZ
);
