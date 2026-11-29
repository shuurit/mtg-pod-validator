-- One-time migration for the live D1 (2026-11): a mirror of the Discord
-- #pod_rules channel (see syncPodRulesChannel in relay.js). schema.sql
-- already has this for a fresh database. Run once from cloudflare-worker/:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2026_11_pod_rules_mirror.sql
-- Then deploy the Worker (npx wrangler deploy).

CREATE TABLE pod_rules_channel (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  channel_id TEXT NOT NULL,
  bot_user_id TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE pod_rules_messages (
  message_id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  author_id TEXT,
  author_name TEXT,
  author_is_bot INTEGER NOT NULL DEFAULT 0,
  author_is_this_bot INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  embeds_json TEXT NOT NULL DEFAULT '[]',
  attachments INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  edited_at TEXT
);
