-- D1 schema for mtg-pod-validator. See the migration plan for the full
-- rationale (Cloudflare Worker README / project plan doc). Mirrors
-- deck-strength.xlsx's Game Log / Current Deck Strength / Player Adjusted
-- Ranks / Deck Win Rates tabs -- Current Deck Strength's "current power",
-- Player Adjusted Win Rate, rankings, and Deck Win Rates are never stored
-- here; they're computed on read from game_results (see relay.js).

CREATE TABLE seasons (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,  -- "Season 3", or playgroup.gg's own league name once auto-created (see below)
  -- playgroup.gg's league id. NULL for seasons migrated from the spreadsheet
  -- (they predate this and have no clean 1:1 playgroup.gg league to point
  -- at). Populated automatically going forward: POST /games (Phase 3)
  -- resolves playgroup.gg's current active league at write time and looks
  -- it up here; if no season has that league_id yet, one is auto-created
  -- using the league's own name as the label -- so starting a new league in
  -- playgroup.gg is what starts a new season here too, no separate manual
  -- step. A plain UNIQUE column can't be added via ALTER TABLE in SQLite
  -- (confirmed the hard way), hence the separate unique index below --
  -- which also correctly allows multiple NULLs, unlike a UNIQUE column
  -- constraint would.
  playgroup_league_id TEXT,
  -- NULL while the season is still live. Set once, by POST /seasons/close --
  -- there's no automatic close today (see resolveSeasonId), only this manual
  -- one. Timestamped so a manually-closed season stays inactive (see
  -- handleAchievements) regardless of what playgroup.gg's active league
  -- later becomes, and so POST /games can refuse new writes for it (see
  -- handleGamesWrite) even while that same league is still technically live.
  closed_at TEXT,
  -- Who closed it -- same pure-accountability reasoning as
  -- games.submitted_by_player_id, nothing reads this back into any logic.
  closed_by_player_id INTEGER REFERENCES players(id)
);
CREATE UNIQUE INDEX idx_seasons_league ON seasons(playgroup_league_id);

CREATE TABLE players (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  playgroup_username TEXT UNIQUE,  -- null for a player with no playgroup.gg account
  -- playgroup.gg's stable numeric user id -- the actual identity key used
  -- for matching (getUserIdToPlayerMap), not playgroup_username above.
  -- Confirmed the hard way that a username is NOT stable: a real player
  -- renamed their playgroup.gg account mid-session, which silently broke
  -- every username-keyed lookup (stopped showing as tracked, decks
  -- disappeared from matching) with no error anywhere. playgroup_username
  -- is kept for display/lookup convenience, not identity. Added via
  -- ALTER TABLE + a separate unique index, same reason as
  -- seasons.playgroup_league_id -- SQLite rejects UNIQUE on ADD COLUMN.
  playgroup_user_id INTEGER,
  -- Discord's stable numeric user id -- the identity key for sign-in (see
  -- requireSession in relay.js). Linked manually, one UPDATE per player, not
  -- self-serve -- the group is small and stable enough that a "claim your
  -- account" flow isn't worth building. Same ALTER TABLE + separate unique
  -- index pattern as playgroup_user_id above, for the same reason (SQLite
  -- rejects UNIQUE on ADD COLUMN).
  discord_user_id TEXT,
  -- 0 hides a player from the whole app: every player list, Standings,
  -- Trophies, Set Up Pod, proposals and the Discord report (see
  -- MEMBER_FILTER in relay.js). Their rows and game_results stay exactly
  -- as they are -- only who's listed changes. Toggled by the admin from
  -- Players & Decks (POST /players/active).
  active INTEGER NOT NULL DEFAULT 1,
  -- Who can toggle active and set a proposal's trial length (see
  -- requireAdmin in relay.js). Set by hand, one UPDATE -- not self-serve.
  is_admin INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX idx_players_pg_user_id ON players(playgroup_user_id);
CREATE UNIQUE INDEX idx_players_discord_user_id ON players(discord_user_id);

CREATE TABLE decks (
  id INTEGER PRIMARY KEY,
  player_id INTEGER NOT NULL REFERENCES players(id),
  name TEXT NOT NULL,
  baseline_power REAL NOT NULL,
  playgroup_deck_id TEXT,
  -- playgroup.gg's own name for this deck (e.g. "Pizza Party!") -- distinct
  -- from `name` above, which is the tracked/commander-based name this app
  -- uses. Not surfaced in the app yet; captured so a deck's playgroup.gg
  -- identity is on record for things like spotting a commander swap that
  -- splits one physical deck into two playgroup.gg deck ids (see the
  -- Leonardo/Michelangelo case this column exists because of).
  playgroup_deck_name TEXT,
  bracket INTEGER,
  archived INTEGER NOT NULL DEFAULT 0,
  -- Explicitly maintained, not inferred from game_results -- a deck with no
  -- logged games isn't reliably "brand new" (older decks' full history
  -- isn't guaranteed to be captured in D1), so this is asserted directly
  -- instead of guessed. Set to 1 by handleRosterWrite when a deck is
  -- pulled in via Update the App, cleared back to 0 by handleGamesWrite
  -- the moment any game actually gets logged for it. Set Up Pod exempts
  -- decks where this is 1 from the power-spread check (see
  -- computePlayersData/evaluatePod) -- baseline_power is an unconfirmed
  -- estimate until then.
  new_deck INTEGER NOT NULL DEFAULT 0,
  -- Manually curated, not inferred -- most decks could never have an early
  -- two-card combo, so this gates whether Games to Update even asks about
  -- it for a given deck (see game_results.early_two_card_combo below)
  -- rather than showing that checkbox for every deck in every game.
  potential_bracket_4 INTEGER NOT NULL DEFAULT 0,
  -- playgroup.gg's own color_identity array (e.g. ["G","U"]), collapsed to
  -- a plain string in WUBRG order (e.g. "UG") -- see toCanonicalColorString
  -- in relay.js. NULL means "never captured" (no playgroup_deck_id to match
  -- against, or not synced yet), distinct from "" which means a confirmed
  -- colorless deck -- the two need to render differently (no badge at all
  -- vs. a neutral one), not collapse into the same falsy check. Synced
  -- opportunistically off the same /users/{id}/decks read syncDecksFromPlaygroup
  -- already does for `archived`, and set directly at write time for a deck
  -- added fresh via Update the App -- never guessed or computed here.
  color_identity TEXT,
  -- Deck identity from playgroup.gg's Deck record, synced the same way as
  -- archived/color_identity above (syncDecksFromPlaygroup). Not stats, so
  -- not season-scoped -- a deck's commander art doesn't change per league.
  -- partner_* is NULL for a single-commander deck.
  commander_scryfall_id TEXT,
  commander_art_url TEXT,
  partner_name TEXT,
  partner_art_url TEXT,
  decklist_url TEXT,
  -- The bracket the deck's owner set on playgroup.gg itself. Kept apart
  -- from `bracket` above (this app's own manual declaration) and never
  -- copied into it. Used as the deck's bracket when `bracket` is NULL (see
  -- applyPlaygroupBracket in relay.js).
  playgroup_bracket INTEGER
);

CREATE TABLE games (
  id INTEGER PRIMARY KEY,
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  game_num INTEGER NOT NULL,       -- scoped per season, matches today's Game Log
  played_at TEXT NOT NULL,
  pod_size INTEGER NOT NULL,
  -- INTEGER, not TEXT -- a JS number bound into a TEXT-affinity column
  -- gets REAL-to-TEXT cast by SQLite regardless of whether it's whole
  -- (confirmed the hard way: two real games got stored as "944159.0" /
  -- "945272.0" the moment they were written through the live app, not
  -- just via the one-time migration script that originally introduced
  -- this for a couple of rows). INTEGER affinity converts a whole-valued
  -- REAL back to a clean integer on write, so this can't recur regardless
  -- of how a future write path binds the value.
  playgroup_game_id INTEGER UNIQUE,
  -- Who was actually signed in when this game was submitted -- nullable so
  -- games logged before sign-in existed (or a session that's since expired)
  -- aren't a problem. Purely for accountability now that writes require
  -- auth; nothing reads this back into any calculation.
  submitted_by_player_id INTEGER REFERENCES players(id),
  -- Both straight from playgroup.gg's own event log (game-level, not
  -- per-player) -- see computeAndStoreGameEventStats in relay.js. Nullable:
  -- backfilled for existing games same as game_event_stats itself, and
  -- win_con specifically can be null if a game ended without one ever
  -- being set. Power the Timmy/Johnny-award and "goes first" achievements
  -- (GET /achievements); neither feeds the power-spread math.
  win_con TEXT,
  starting_player_id INTEGER REFERENCES players(id),
  -- Also from playgroup.gg's game record, same computeAndStoreGameEventStats
  -- pass: ended_at minus started_at (raw wall-clock, pauses included), and
  -- playgroup.gg's own total_rounds (which can under-report the last turn
  -- by one -- see deriveGameFieldsFromRawGame in app.js).
  duration_seconds INTEGER,
  total_rounds INTEGER,
  -- 1 when a bracket 4 winner won via land denial (the checkbox on the
  -- winner's card in Games to Update). The whole game then counts at
  -- LAND_DENIAL_WEIGHT (relay.js) for everyone in it: PAWR is weighted on
  -- read, and game_results.game_calculated_deck_strength is stored already
  -- blended toward the deck's previous strength.
  land_denial INTEGER NOT NULL DEFAULT 0,
  UNIQUE(season_id, game_num)
);

CREATE TABLE game_results (
  game_id INTEGER NOT NULL REFERENCES games(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  deck_id INTEGER NOT NULL REFERENCES decks(id),
  commander_strength REAL NOT NULL,
  result INTEGER NOT NULL,   -- 1=win, 0=loss
  place INTEGER NOT NULL,
  knockouts INTEGER NOT NULL,
  tov INTEGER NOT NULL,
  pop_off INTEGER NOT NULL,
  disruptions INTEGER NOT NULL,
  recoveries INTEGER NOT NULL,
  games_clearly_behind INTEGER NOT NULL,
  bracket INTEGER NOT NULL,
  -- Computed once at write time and stored (not recomputed on every read),
  -- same as a spreadsheet's cached formula value. Named for what they are
  -- rather than the Game Log's column letters, so PRAGMA table_info (which
  -- shows no comments) is still self-explanatory to anyone querying this
  -- table directly. Names below map 1:1 to computeGameRowFormulas' own
  -- {J,K,L,M,N,O,Q,U,X} return keys in that order.
  adjusted_pod_size_score REAL NOT NULL,      -- J: Adjusted Pod Size Win/Loss Score
  knockout_score REAL NOT NULL,               -- K: Knockout Score
  deck_strength_differential REAL NOT NULL,   -- L: Deck Strength Comparison Differential
  win_probability REAL NOT NULL,              -- M: Win Probability based on Deck Strength
  player_score REAL NOT NULL,                 -- N: Player Score
  normalized_player_score REAL NOT NULL,      -- O: Normalized Player Score
  normalized_tov REAL NOT NULL,               -- Q: Normalized TOV
  deck_resilience_score REAL NOT NULL,        -- U: Deck Resilience Score
  game_calculated_deck_strength REAL NOT NULL, -- X: Game Calculated Deck Strength
  -- Only ever asked about (and meaningful) for a deck flagged
  -- decks.potential_bracket_4 -- 0 for every other deck's games, not a real
  -- "no" so much as "never asked". computePlayersData looks at each deck's
  -- 5 most recent games; 3+ with this set surfaces a "Bracket 4 pattern"
  -- badge (see app.js's buildComboBadge) -- read-time only, never writes
  -- decks.bracket and never resets power.
  early_two_card_combo INTEGER NOT NULL DEFAULT 0,
  -- playgroup.gg's league-scoped Elo for this deck after this game, and the
  -- change from the game before (elo_history?league_id=<the game's own
  -- season's playgroup_league_id>). Never global Elo, never another
  -- league's. NULL for seasons with no playgroup_league_id.
  elo_rating INTEGER,
  elo_delta INTEGER,
  PRIMARY KEY (game_id, player_id)
);

CREATE INDEX idx_decks_player ON decks(player_id);
CREATE INDEX idx_games_season ON games(season_id);
CREATE INDEX idx_game_results_player ON game_results(player_id);
CREATE INDEX idx_game_results_deck ON game_results(deck_id);

-- Per-player, per-game stats summed from playgroup.gg's own event log
-- (normal_damage/commander_damage/healing/kill events) plus its
-- participations' self-reported fields -- see
-- computeAndStoreGameEventStats in relay.js. Computed once, either at
-- write time (handleGamesWrite, which already resolves playgroup_game_id)
-- or via the one-time POST /achievements/backfill pass for games logged
-- before this table existed -- same "compute once, store the result"
-- pattern game_results already uses for its own formula columns, never
-- recomputed live on every read. Added for the Seasonal Achievements
-- feature (GET /achievements); none of these columns feed the
-- power-spread math.
CREATE TABLE game_event_stats (
  game_id INTEGER NOT NULL REFERENCES games(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  damage_dealt INTEGER NOT NULL DEFAULT 0,
  healing_done INTEGER NOT NULL DEFAULT 0,
  knockouts INTEGER NOT NULL DEFAULT 0,
  -- Straight from playgroup.gg's participations array, not derived --
  -- self-reported per player per game. Nullable, not "0 means none":
  -- confirmed against a real game that mulligans_taken in particular is
  -- often null (not consistently recorded).
  fun_rating INTEGER,
  salt_rating INTEGER,
  mulligans_taken INTEGER,
  -- self_rating has no participations-level equivalent (unlike the three
  -- above) -- it only exists as its own event kind, so this is read from
  -- events directly, not the participations array. A distinct metric from
  -- fun_rating, confirmed against a real game where the same player's
  -- fun_rating and self_rating disagreed.
  self_rating INTEGER,
  -- Same normal_damage/commander_damage/healing events as damage_dealt/
  -- healing_done above, just summed by receiver_user_id instead of
  -- user_id -- what this player took/received rather than dealt out.
  damage_taken INTEGER NOT NULL DEFAULT 0,
  healing_received INTEGER NOT NULL DEFAULT 0,
  -- Derived, not a raw field: the game's life_amount (starting life total)
  -- minus damage_taken plus healing_received. Can go negative (a player
  -- eliminated well past zero) or above life_amount (healed past
  -- starting life, which real Commander games do allow) -- both are
  -- accurate, not errors.
  ending_life INTEGER,
  -- pause_start/pause_stop and undo events, both previously uncaptured.
  -- pauses_called counts pause_start events attributed to whoever called
  -- them; pause_seconds pairs each pause_start with the next pause_stop
  -- chronologically (not necessarily the same user_id -- anyone can
  -- resume) and sums the duration, still attributed to whoever called the
  -- pause. undos is a plain per-player event count.
  pauses_called INTEGER NOT NULL DEFAULT 0,
  pause_seconds INTEGER NOT NULL DEFAULT 0,
  undos INTEGER NOT NULL DEFAULT 0,
  -- Longest single pass_turn-to-pass_turn gap this player had in this
  -- game (seconds), raw wall-clock time, not pause-adjusted. Confirmed
  -- against a real ~7-hour game that a long turn usually means the whole
  -- table slowed down together late in a marathon session, not one player
  -- stalling -- a fun/quirky stat, not a rigorous one. 0 (not null) when
  -- the game has no start_game event to anchor the first turn from.
  longest_turn_seconds INTEGER NOT NULL DEFAULT 0,
  -- Shortest single pass_turn-to-pass_turn gap this player had in this
  -- game (seconds), same raw wall-clock measurement as longest_turn_seconds
  -- above. Nullable (not 0-as-sentinel like longest_turn_seconds): a real
  -- turn genuinely can take 0 seconds (nothing to do, pass immediately),
  -- so null is what means "no turn timing for this game" here, not 0.
  shortest_turn_seconds INTEGER,
  -- turn_count/total_turn_seconds back the Speedrun achievement's season
  -- average (sum(total_turn_seconds)/sum(turn_count) across every game a
  -- player has this season, see relay.js) rather than a single min/max
  -- reading -- a single fastest or slowest turn is too easily a logging
  -- artifact (two pass_turn events landing in the same wall-clock second)
  -- to be a fair "fastest player" trophy on its own; a season-wide average
  -- absorbs one outlier turn instead of being decided by it. Same raw
  -- wall-clock/no-start_game-means-no-timing caveats as longest/
  -- shortest_turn_seconds above.
  turn_count INTEGER NOT NULL DEFAULT 0,
  total_turn_seconds INTEGER NOT NULL DEFAULT 0,
  -- life_loss / poison_tokens / mill events, summed by receiver (falling
  -- back to user_id when an event has no receiver). life_lost also comes
  -- off ending_life above, alongside damage_taken.
  life_lost INTEGER NOT NULL DEFAULT 0,
  poison_received INTEGER NOT NULL DEFAULT 0,
  cards_milled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (game_id, player_id)
);

-- One row per (achievement, player) who's voted on whether that achievement
-- (identified by its ACHIEVEMENTS id in relay.js, e.g. "most-damage" -- not
-- a table of its own, so no foreign key) should stay in the lineup or get
-- cut before the season ends. vote is 1 (keep) or -1 (cut), never both --
-- voting again just overwrites this player's prior vote (see
-- handleAchievementVote's ON CONFLICT), and retracting a vote entirely
-- deletes the row rather than storing a third "no opinion" value.
CREATE TABLE achievement_votes (
  achievement_id TEXT NOT NULL,
  player_id INTEGER NOT NULL REFERENCES players(id),
  vote INTEGER NOT NULL,
  PRIMARY KEY (achievement_id, player_id)
);

-- Free-text feedback about the achievements list overall -- not tied to
-- any one achievement, and never read back or rendered anywhere in the
-- app (see POST /achievements/comment); read directly via wrangler d1
-- execute when actually deciding what to keep/cut. One row per submission
-- rather than upserted per player like achievement_votes -- there's no
-- single "current" comment to replace, so multiple submissions over time
-- just accumulate.
CREATE TABLE achievement_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id INTEGER NOT NULL REFERENCES players(id),
  comment TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per winner of each (season, achievement) once that season is frozen
-- permanently (a tie is shared, so one trophy can have several rows) -- see mintSeasonAwardsIfNeeded in relay.js. achievement_id
-- matches ACHIEVEMENTS[].id in relay.js, same "no FK, it's not a table of
-- its own" convention as achievement_votes.achievement_id above. The winner
-- columns are never updated or deleted once written -- a season's trophy
-- case is permanent, even if underlying game data were ever corrected
-- later. The one exception is the runner_up_* columns: rows minted before
-- they existed can have them filled in once, by POST
-- /achievements/backfill-runner-ups (only WHERE runner_up_player_id IS
-- NULL, never overwriting). Absence of any rows for a season just means it
-- hasn't been minted yet, not that it has no winners.
CREATE TABLE season_awards (
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  achievement_id TEXT NOT NULL,
  player_id INTEGER NOT NULL REFERENCES players(id),
  value REAL,               -- winner.value at mint time, may be null
  display TEXT NOT NULL,    -- winner.display, frozen verbatim forever
  minted_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- The best result by anyone other than the winner(s), computed from the same
  -- season data at mint time (see computeSeasonAchievements in relay.js).
  -- Drives the Trophy Case's "So close" box. All three NULL when nobody
  -- else qualified.
  runner_up_player_id INTEGER REFERENCES players(id),
  runner_up_value REAL,
  runner_up_display TEXT,
  PRIMARY KEY (season_id, achievement_id, player_id)
);
CREATE INDEX idx_season_awards_player ON season_awards(player_id);
CREATE INDEX idx_season_awards_runner_up ON season_awards(runner_up_player_id);

-- Up to 3 trophies a player chooses to show next to their name on the
-- Player Win Rates tab (see POST /trophy-case/pins in relay.js). Only ever
-- written for the signed-in player's own id, and only for trophies they've
-- actually won (a season_awards row with their player_id). achievement_id
-- follows the same no-FK convention as season_awards above; pins on a
-- since-retired achievement are filtered out on read rather than deleted.
CREATE TABLE trophy_pins (
  player_id INTEGER NOT NULL REFERENCES players(id),
  achievement_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 2),
  pinned_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (player_id, achievement_id),
  UNIQUE (player_id, position)
);

-- The one shared Set Up Pod table everyone's phone reads and writes (see
-- GET/POST /table in relay.js). A single row (id is always 1): the whole
-- table is one JSON blob -- seats, who picked which deck, the last check --
-- because it's small, always read and written whole, and never queried by
-- field. `version` bumps on every write and doubles as the optimistic lock
-- (a write only lands if the version it read is still current) and as the
-- cheap "anything new?" check each phone polls with. updated_at is epoch
-- milliseconds; a table untouched for a night (TABLE_TTL_MS) reads as empty.
-- Deck picks stay in here only -- GET /table masks them per viewer.
CREATE TABLE live_table (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Pod Proposals: house rules and ideas the pod votes on (see GET/POST
-- /proposals in relay.js). kind decides how the app lays the bullets out:
-- a rule change reads as Out -> In, an idea as Pros & Cons. Per the pod's
-- Voting rule, a vote is decided only when it closes (voting_closes_at),
-- never early: more Yes than No among the votes cast moves it straight to
-- adopted, more No to shelved, and a tie waits for the admin to record a
-- team battle's winner (tie_winner). A shelved proposal can be reopened
-- (back to open, votes cleared). See settleProposals. ('trial' is no
-- longer entered -- trials are off for now -- but stays valid for history.)
CREATE TABLE proposals (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('rule', 'idea')),
  title TEXT NOT NULL,
  applies_to TEXT,
  -- Set once at posting and never changed, so nobody can reveal votes
  -- partway through. GET /proposals returns only counts (plus the viewer's
  -- own vote) when this is 1.
  anonymous INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'trial', 'adopted', 'shelved')),
  shelved_reason TEXT CHECK (shelved_reason IN ('majority_no', 'expired')),
  proposed_by_player_id INTEGER NOT NULL REFERENCES players(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- 7 days after posting (or reopening). The vote is decided the first
  -- time it's read after this; with no votes at all it's shelved as
  -- 'expired'.
  voting_closes_at TEXT NOT NULL,
  decided_at TEXT,
  trial_games INTEGER NOT NULL DEFAULT 4,
  -- games.id of the newest game when the trial started; the trial counts
  -- games logged after it. An id, not a timestamp, so it can't be thrown by
  -- played_at formats.
  trial_after_game_id INTEGER,
  reopen_count INTEGER NOT NULL DEFAULT 0,
  -- The proposal's native poll in the Discord vote channel, posted through
  -- archidekt-trading-app's Tonk Tonk bot (see postProposalToDiscord in
  -- relay.js). Set for every non-anonymous proposal posted once POD_VOTE_KEY
  -- is configured; a proposal with a poll is voted on only in Discord, and
  -- syncProposalPolls copies the poll's voters into proposal_votes.
  -- Anonymous proposals never get one (a Discord poll shows who voted), so
  -- they keep voting in the app. All five are cleared when a proposal is
  -- reopened, which posts a fresh poll.
  --   discord_url: the jump link to the poll message.
  --   discord_synced_at: when the poll's voters were last read.
  --   discord_closed_at: when the poll was ended and the result posted
  --     under it, once the proposal was decided.
  discord_channel_id TEXT,
  discord_message_id TEXT,
  discord_url TEXT,
  discord_synced_at TEXT,
  discord_closed_at TEXT,
  -- What a kind 'rule' proposal does to house_rules when it passes
  -- (applyProposalRuleChange in relay.js): 'add' a new rule named
  -- rule_name, 'change' rule rule_target_id's text, or 'remove' it. The new
  -- text is the proposal's In bullets. NULL for ideas.
  rule_action TEXT CHECK (rule_action IN ('add', 'change', 'remove')),
  rule_target_id INTEGER REFERENCES house_rules(id),
  rule_name TEXT,
  -- A vote that closes tied is settled by a team battle (the Voting
  -- rule); the admin records which side won.
  tie_winner TEXT CHECK (tie_winner IN ('yes', 'no'))
);

-- Every bullet on a proposal. side 'out'/'in' are the proposer's own rule
-- text; 'pro'/'con' can be added by any active player while voting is open.
CREATE TABLE proposal_points (
  id INTEGER PRIMARY KEY,
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  side TEXT NOT NULL CHECK (side IN ('out', 'in', 'pro', 'con')),
  text TEXT NOT NULL,
  added_by_player_id INTEGER NOT NULL REFERENCES players(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_proposal_points_proposal ON proposal_points(proposal_id);

-- A copy of the Discord #pod_rules channel, refreshed by
-- syncPodRulesChannel (relay.js) through archidekt-trading-app's
-- /api/internal/pod-rules/list -- what the house rules there say, and which
-- message holds each. Only messages the bot wrote (author_is_this_bot) can
-- ever be edited or deleted by it. pod_rules_channel is its one-row header:
-- the channel, the bot's own Discord id, and when it was last read.
CREATE TABLE pod_rules_channel (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  channel_id TEXT NOT NULL,
  bot_user_id TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  -- 1 once house_rules may be posted to the channel (publishPodRules);
  -- set by hand after the first post's text was approved.
  publishing INTEGER NOT NULL DEFAULT 0,
  -- The bot's "Pod Rules" header message above the rules.
  header_message_id TEXT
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

-- The pod's house rules, one bot message each in #pod_rules (see
-- publishPodRules in relay.js). Shown as bullets with a short bold name
-- ("Scooping"), never a number, so removing one never renumbers the rest;
-- id is internal only. Imported 2026-11-29 from the channel's original
-- single message (migration_2026_11_house_rules.sql).
--   locked: can't be voted on (Banned cards, per the Voting rule).
--   status 'removed': its message is deleted; the row stays as history.
--   discord_content: exactly what its message says now -- when the
--     rendered rule differs, publishPodRules edits the message.
--   *_by_proposal_id: the vote that added, last changed, or removed it.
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

-- Deadline reminders a proposal's vote has sent (runProposalReminders in
-- relay.js): one row per stage -- 3 days, 1 day, 3 hours, 1 hour and 10
-- minutes before voting closes -- each DMed once to the active members who
-- hadn't voted yet; sent/failed count them. Cleared when it's reopened.
CREATE TABLE proposal_reminders (
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  stage TEXT NOT NULL CHECK (stage IN ('3d', '1d', '3h', '1h', '10m')),
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (proposal_id, stage)
);

-- Who was DMed about a proposal's vote, and who couldn't be (usually DMs
-- from server members turned off). Replaced each time it's announced.
CREATE TABLE proposal_notifications (
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  error TEXT,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (proposal_id, player_id)
);

-- One vote per player per proposal; changing a vote overwrites the row.
-- Cleared when a shelved proposal is reopened.
CREATE TABLE proposal_votes (
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  vote TEXT NOT NULL CHECK (vote IN ('yes', 'no')),
  voted_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (proposal_id, player_id)
);

-- Build a Deck's saved results (GET/POST/DELETE /deck-builder/builds in
-- relay.js), one player's own only: what was built and how, so it can be
-- shown again as saved or rebuilt from today's EDHREC data.
--   commander / commander2: the deck's commander name(s), as Scryfall
--     spells them; commander2 only for a two-commander deck.
--   options_json: { budget, excludeDeckCards, pinned, excluded, theme,
--     request, pairFallback, picks } -- the settings buildDeck ran with
--     (see snapshotBuildOptions in deck-builder.js).
--   cards_json: { cards: [{ name, oracleId, status, price, type }],
--     basics: [{ name, count }], tally } -- the list as it was, prices as
--     at save time.
-- At most DECK_BUILDS_PER_PLAYER (25) rows per player.
CREATE TABLE deck_builds (
  id INTEGER PRIMARY KEY,
  player_id INTEGER NOT NULL REFERENCES players(id),
  commander TEXT NOT NULL,
  commander2 TEXT,
  bracket INTEGER NOT NULL CHECK (bracket BETWEEN 1 AND 5),
  options_json TEXT NOT NULL,
  cards_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_deck_builds_player ON deck_builds(player_id, updated_at);

-- The Decks tab's stored copy of each Archidekt deck a player opens (see
-- migration_2026_11_deck_snapshots.sql and readDeckSnapshot in relay.js):
-- the GET /my-decks/cards answer as JSON, the deck's own last edit on
-- Archidekt when it was read, and when that was. A deck opens from here at
-- once; the page re-reads it in the background when Archidekt says it
-- changed, and the hourly job (scheduled in relay.js) keeps old copies fresh.
CREATE TABLE deck_snapshots (
  player_id INTEGER NOT NULL REFERENCES players(id),
  archidekt_deck_id INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  archidekt_updated_at TEXT,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (player_id, archidekt_deck_id)
);
CREATE INDEX idx_deck_snapshots_fetched ON deck_snapshots(fetched_at);

-- Which Archidekt deck a deck is, for decks with no decklist link on
-- playgroup.gg. Written when its owner links it in the Decks tab; only the
-- bracket check reads it (DECK_LIST_URL in relay.js). Apart from
-- decks.decklist_url, which every playgroup.gg sync overwrites.
CREATE TABLE deck_archidekt_links (
  deck_id INTEGER PRIMARY KEY REFERENCES decks(id),
  decklist_url TEXT NOT NULL
);

-- The bracket check's last result for each deck with an Archidekt list (see
-- "Bracket check" in relay.js). The floor is applied when a deck is read,
-- never written to decks.bracket, so fixing the list undoes it.
CREATE TABLE deck_bracket_checks (
  deck_id INTEGER PRIMARY KEY REFERENCES decks(id),
  -- The list that was read. A deck whose list link has changed since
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
