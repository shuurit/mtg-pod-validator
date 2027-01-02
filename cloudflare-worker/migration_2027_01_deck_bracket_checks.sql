-- One-time migration for the live D1 (2027-01): deck_bracket_checks, the
-- bracket check's last result for each deck. schema.sql already has it for a
-- fresh database. A new table only, so nothing existing changes. Run once
-- from cloudflare-worker/:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2027_01_deck_bracket_checks.sql
-- Then deploy the Worker (npx wrangler deploy). Without the table the new
-- relay.js still runs; it just has no checks to apply.

CREATE TABLE IF NOT EXISTS deck_bracket_checks (
  deck_id INTEGER PRIMARY KEY REFERENCES decks(id),
  -- The list that was read. A deck whose decklist_url has changed since
  -- counts as unchecked.
  decklist_url TEXT NOT NULL,
  -- The lowest bracket the list fits; NULL if it has never been read.
  floor INTEGER CHECK (floor BETWEEN 1 AND 5),
  -- Why: { gameChangers, fastMana, combos, review } (bracketFacts in relay.js).
  facts_json TEXT,
  checked_at TEXT,
  -- The last try, and why it failed. A failed try keeps the last good floor.
  attempted_at TEXT NOT NULL DEFAULT (datetime('now')),
  error TEXT
);
