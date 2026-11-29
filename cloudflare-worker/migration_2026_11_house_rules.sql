-- One-time migration for the live D1 (2026-11): the pod's house rules as
-- data (house_rules), one bot message each in #pod_rules (see
-- publishPodRules in relay.js), imported from the single #pod_rules message
-- as it stood on 2026-11-29 -- same wording, with a short name per rule in
-- place of its number, and Voting's "except Rule 2" reworded to "except
-- Banned cards" to match. Run once from cloudflare-worker/:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2026_11_house_rules.sql
-- Then deploy the Worker. Nothing is posted until
-- pod_rules_channel.publishing is set to 1.

CREATE TABLE house_rules (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  position INTEGER NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  discord_message_id TEXT,
  discord_content TEXT,
  added_by_proposal_id INTEGER REFERENCES proposals(id),
  changed_by_proposal_id INTEGER REFERENCES proposals(id),
  removed_by_proposal_id INTEGER REFERENCES proposals(id),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE pod_rules_channel ADD COLUMN publishing INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pod_rules_channel ADD COLUMN header_message_id TEXT;

INSERT INTO house_rules (id, name, text, position, locked) VALUES
  (1, 'Voting', 'Pod decisions are made by majority vote of active members, and any rule except Banned cards can be voted on again. Whoever proposes a vote must tell all eligible voters what it’s about and when it closes on the day it starts. Votes run for one week and can’t end early, members can change their vote until the deadline, anyone who doesn’t vote counts as abstaining, and ties are settled by a team battle.', 1, 0),
  (2, 'Banned cards', 'Banned cards in Commander will remain banned and cannot be voted on.', 2, 1),
  (3, 'Hybrid mana', 'As a pod, we voted to remove the hybrid mana rule. (but kept the ruling on textbox mana restrictions)', 3, 0),
  (4, 'Proxies', 'Other Pod members may use proxies only as copies of cards they already own in order to mitigate card swapping between decks. (Physical copy or in unopened precon)', 4, 0),
  (5, 'Land denial', 'Land Denials is allowed. Decks will be considered bracket 4 and the win/loss percentage is at .5 not at 1.', 5, 0),
  (6, 'Turn timer', 'Turn timer in effect after X amount of game time has passed. Turn time is Y minutes. X is 30 minutes per player. Y is fixed 10 minutes.', 6, 0),
  (7, 'Weeknight cutoff', 'Weeknight Games (Work the next day) will have a cutoff time of 11pm Mountain. If the game was official it will at that point become an unofficial game for the stats. Players may continue to play if they wish or scoop to catch some ZZZ.', 7, 0),
  (8, '1v1 games', '1v1s do not count towards the season stats.', 8, 0),
  (9, 'Scooping', 'Pod members can scoop during games at sorcery speed. (During one of the players main phases)', 9, 0),
  (10, 'Season opt-out', 'Pod members can opt out at the beginning of a season but they will not participate for prizing.(Top 3)', 10, 0);
