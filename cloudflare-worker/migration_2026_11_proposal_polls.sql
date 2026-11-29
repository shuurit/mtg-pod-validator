-- One-time migration for the live D1 (2026-11): Pod Proposals voted on as
-- native Discord polls in the vote channel (see postProposalToDiscord and
-- syncProposalPolls in relay.js). schema.sql already has all of this for a
-- fresh database. Run once from cloudflare-worker/:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2026_11_proposal_polls.sql
-- Then deploy the Worker (npx wrangler deploy) -- the new relay.js reads
-- these columns, so run this migration first.

ALTER TABLE proposals ADD COLUMN discord_channel_id TEXT;
ALTER TABLE proposals ADD COLUMN discord_message_id TEXT;
ALTER TABLE proposals ADD COLUMN discord_url TEXT;
ALTER TABLE proposals ADD COLUMN discord_synced_at TEXT;
ALTER TABLE proposals ADD COLUMN discord_closed_at TEXT;

CREATE TABLE proposal_notifications (
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  error TEXT,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (proposal_id, player_id)
);
