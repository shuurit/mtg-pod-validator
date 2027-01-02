-- One-time migration for the live D1 (2027-01): deck_archidekt_links, and the
-- links for the active players' decks that had none on playgroup.gg.
-- schema.sql already has the table for a fresh database. Nothing existing
-- changes. Run BEFORE deploying, from cloudflare-worker/:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2027_01_deck_archidekt_links.sql
-- Without the table the new relay.js still runs, but no deck is checked.

-- Which Archidekt deck a deck is, for decks with no decklist link on
-- playgroup.gg. Written when its owner links it in the Decks tab; only the
-- bracket check reads it (DECK_LIST_URL in relay.js). Apart from
-- decks.decklist_url, which every playgroup.gg sync overwrites.
CREATE TABLE IF NOT EXISTS deck_archidekt_links (
  deck_id INTEGER PRIMARY KEY REFERENCES decks(id),
  decklist_url TEXT NOT NULL
);

-- From the links made in the Decks tab, and for the rest from the player's
-- own Archidekt decks, matched by commander. Decks 4 and 24 are borrowed, so
-- they point at the deck's owner's list.
INSERT OR IGNORE INTO deck_archidekt_links (deck_id, decklist_url)
SELECT v.column1, 'https://archidekt.com/decks/' || v.column2 FROM (VALUES
  (1, 17622698),
  (3, 21795940),
  (4, 23408279),
  (6, 18800938),
  (7, 19856077),
  (9, 19728396),
  (13, 17745873),
  (15, 17696556),
  (20, 18193368),
  (21, 20299735),
  (22, 21788343),
  (24, 21795940),
  (26, 22828153),
  (27, 16884491),
  (29, 18619512),
  (31, 18615238),
  (34, 15947433),
  (35, 20372460),
  (91, 28845274),
  (36, 15868095),
  (37, 19636860),
  (38, 15824740),
  (39, 18897777),
  (40, 17666456),
  (42, 17170409),
  (47, 16302495),
  (48, 16007445)
) v JOIN decks d ON d.id = v.column1;
