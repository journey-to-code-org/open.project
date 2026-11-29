CREATE TABLE IF NOT EXISTS installations (
  installation_id BIGINT PRIMARY KEY,
  account_login TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'deleted')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
