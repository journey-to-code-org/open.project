-- Tracker comment sync (ADR 0012, amendment D68). One row for each comment copied between a GitHub item and its linked
-- ticket, claimed before the copy is posted, so a retried job or a redelivered webhook never posts the same comment
-- twice. Ids only: no comment text. Removing the link removes its rows. Every statement here is idempotent.
CREATE TABLE IF NOT EXISTS tracker_comment_syncs (
  link_id TEXT NOT NULL REFERENCES tracker_links (id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('to_tracker', 'to_github')),
  source_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, direction, source_id)
);
