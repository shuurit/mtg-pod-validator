-- One-time migration for the live D1 (2026-11): which deadline reminders
-- each proposal's vote has sent (see runProposalReminders in relay.js).
-- schema.sql already has this for a fresh database. Run once from
-- cloudflare-worker/:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2026_11_proposal_reminders.sql
-- Then deploy the Worker.

CREATE TABLE proposal_reminders (
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  stage TEXT NOT NULL CHECK (stage IN ('3d', '1d', '3h', '1h', '10m')),
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (proposal_id, stage)
);
