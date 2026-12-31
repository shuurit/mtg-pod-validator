-- One-time migration for the live D1 (2026-12): tied trophies are shared, so
-- season_awards needs one row per winner instead of one per trophy. SQLite
-- can't alter a primary key, so this copies the table into one with the
-- wider key; every existing row is kept exactly as it is. Run once from
-- cloudflare-worker/, BEFORE deploying the Worker and before closing a season:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2026_12_shared_trophies.sql
-- Then deploy the Worker (npx wrangler deploy). In the other order nothing
-- breaks, but a season closed in between would drop every co-winner.

CREATE TABLE season_awards_new (
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  achievement_id TEXT NOT NULL,
  player_id INTEGER NOT NULL REFERENCES players(id),
  value REAL,
  display TEXT NOT NULL,
  minted_at TEXT NOT NULL DEFAULT (datetime('now')),
  runner_up_player_id INTEGER REFERENCES players(id),
  runner_up_value REAL,
  runner_up_display TEXT,
  PRIMARY KEY (season_id, achievement_id, player_id)
);
INSERT INTO season_awards_new
  (season_id, achievement_id, player_id, value, display, minted_at, runner_up_player_id, runner_up_value, runner_up_display)
  SELECT season_id, achievement_id, player_id, value, display, minted_at, runner_up_player_id, runner_up_value, runner_up_display
  FROM season_awards;
DROP TABLE season_awards;
ALTER TABLE season_awards_new RENAME TO season_awards;
CREATE INDEX idx_season_awards_player ON season_awards(player_id);
CREATE INDEX idx_season_awards_runner_up ON season_awards(runner_up_player_id);
