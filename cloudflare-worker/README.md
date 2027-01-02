# mtg-pod-validator relay

This Worker holds its credentials server-side so the browser never sees
any of them, and reads/writes the app's Cloudflare D1 database directly.
Six secrets, the same list as the `Secrets:` block at the top of
`relay.js`:

- **GITHUB_TOKEN** — fires a `repository_dispatch` event at the repo after
  a game is submitted (`POST /games`), to trigger the Discord-posting
  workflow, and after a season's trophies lock in, to trigger the
  season-video workflow. Nothing else uses this token; it never touches
  repo contents directly.
- **PLAYGROUP_API_KEY** — reads playgroup.gg live (games, active-league
  membership, and full member/deck rosters) so the app doesn't need a
  manually-regenerated static file.
- **DISCORD_CLIENT_SECRET** — completes Discord sign-in: `GET
  /auth/discord/callback` exchanges the OAuth code for the player's Discord
  identity. The matching client ID is public and lives in the code as
  `DISCORD_CLIENT_ID`.
- **INTERNAL_API_KEY** — lets `scripts/discord_report.py` (running in
  GitHub Actions, with no Discord account) read `GET /players`, `/games`
  and `/deck-win-rates` by sending an `X-Internal-Key` header instead of
  signing in. Must match the `RELAY_INTERNAL_KEY` GitHub repo secret.
- **SEASON_ANNOUNCE_API_KEY** — shared secret for the "Season X Winners"
  Discord post at season close, which this Worker asks the separate
  archidekt-trading-app Worker (Tonk Tonk's bot) to send. Must match that
  project's own `SEASON_ANNOUNCE_API_KEY`.
- **POD_VOTE_KEY** — lets this Worker post each non-anonymous Pod Proposal
  as a native poll in the Discord vote channel, read its voters back, end it
  once decided, and DM active members about every new vote — all through
  the same archidekt-trading-app bot (`POST /api/internal/pod-vote/*`). Must
  match that project's own `POD_VOTE_KEY`. Unset, proposals vote in the app
  only, as before. Needs `migration_2026_11_proposal_polls.sql` run first.
  `GET /debug/proposal-discord?id=N` shows exactly what would be posted for
  proposal N without posting it.

It also uses a **KV namespace** (`DECK_CACHE`, no secret involved — just
storage), for:

- Remembering which games have already been confirmed as part of the
  active league, so each `/playgroup-games` run only has to check decks
  from games it hasn't classified yet. A game within 3 days of being
  played gets periodically re-verified (at most once per 10 min) instead
  of trusted forever right away, since a human can still reassign or
  remove its league on playgroup.gg after the fact — confirmed both
  directions the hard way. `?recheck=<game_id>` forces one specific game
  to go through classification again immediately.
- Caching playgroup.gg's *active league* itself for 60 seconds
  (`getActiveLeagueId`) — the two playgroup.gg calls this takes measured
  ~1.6s combined in production, and it's called by `/playgroup-games`,
  `/roster-diff`, and `POST /games`' season resolution. The active league
  only actually changes when a season rolls over, weeks apart, so a 60s
  cache window is effectively free correctness-wise for a real ~1.6s
  latency cut on every request that lands within it of another. (60s, not
  a shorter value — Workers KV rejects any `expirationTtl` below 60.)

Neither `/playgroup-games` nor `/roster-diff` cache their *response* at
all (`Cache-Control: no-store`) — both exist specifically to answer "what's
true on playgroup.gg right now," so a cached answer would defeat the
point. The KV caching above is a different thing: it's caching
*expensive-to-derive* data (league classification, the active league
itself), not the response.

## Rate limiting

Every request (any method, any path, before routing) is checked against a
per-IP budget — 20 requests per 15 seconds, tracked via the Cache API
(`caches.default`), not KV, so the limiter itself never eats into the KV
budget it exists to protect. Past the budget, the Worker returns `429` with
a `Retry-After` header instead of doing any work.

The one exception is `/table` (the shared Set Up Pod, below): every phone at
the table polls it every few seconds, all behind the venue's single Wi-Fi
IP, so it's counted per signed-in person instead (a hash of the session
token, 60 requests per 15 seconds) and never against the shared IP budget.

This exists because a single client hitting `/playgroup-games` and
`/roster-diff` many times per second — confirmed via Cloudflare's request
log, one IP, sub-second bursts — is enough to blow the KV daily write cap
in minutes even though each individual call is cheap. It's a budget, not a
one-at-a-time lock, so a few players refreshing at once from the same home
network never trips it.

**Known gap:** `caches.default` is documented to have no effect on a plain
`*.workers.dev` deployment (only Workers reachable through a custom domain
get a working Cache API) — this Worker doesn't have one yet, so this
limiter most likely isn't actually enforcing anything right now, silently.
`isRateLimited` fails open on any error for the same reason: a broken or
unsupported limiter should never take real traffic down with it. Actually
restoring protection needs a custom domain (which would also unlock
Cloudflare's Bot Fight Mode / Rate Limiting Rules at the edge, before
requests even reach the Worker) or a different counter mechanism that
works without one.

## Endpoints

- `GET /playgroup-games` — live active-league games. Always fresh.
- `GET /roster-diff` — every playgroup member (tracked or not) and their
  full deck list, independent of games played. Powers the "Update the
  App" tab's detection. Always fresh.
- `GET /debug/game?id=<game_id>[&events=true]` — raw pass-through of one
  game exactly as playgroup.gg returns it (no filtering or
  classification). Not used by the main data endpoints above, but *is*
  used by the app's Games to Update tab to pre-fill Place/KOs/TOV from the
  event log — otherwise purely a manual debugging aid.
- `GET /debug/decks?user_id=<playgroup.gg user id>` — same idea as
  `/debug/game`, for one user's deck list instead: raw pass-through of
  exactly what playgroup.gg returns (games_won/games_lost/win_rate_percentage/
  most_popular_wincon/etc., none of it filtered onto `/roster-diff`'s own
  whitelisted shape). Not used by the app at all — purely a manual
  debugging aid for checking what fields playgroup.gg's deck API actually
  has before deciding whether/how to surface something new.
- `GET /debug/games-list?limit=<n>` — same idea again, for the playgroup's
  raw games list: unfiltered by `/playgroup-games`' active-league
  classification (which a brand new game might not have yet) or its
  tracked-players-only reshaping, sorted newest first. Existed to answer
  "is this game playgroup.gg says just finished actually visible via the
  API yet" without waiting on classification — `/playgroup-games?recheck=<id>`
  is still the real way to pull a specific unclassified game into the
  app once you know its id. Not used by the app.
- `GET /players` — every player and their decks, with each deck's current
  power (most recent logged game's calculated strength, falling back to
  its baseline) and bracket (the app's own declaration, else playgroup.gg's;
  `bracketCheck.listedTooLow` flags one its list rules out). What app.js's Deck Strength Validator and Games to Update
  read.
- `GET /games` — one row per player per game, every season's full history,
  every stored formula value. What app.js's Games to Update/Player Win
  Rates read (scoped client-side to the current season).
- `GET /rankings` — Player Adjusted Win Rate per player, scoped to the
  current season. app.js still computes its own copy client-side (it also
  needs the same formula for a live pre-submit preview), but
  `computeRankingsData` underneath this route is no longer unused — the
  Most Likely to Win achievement (`GET /achievements`) calls it directly
  (season-scoped, not just "current") so that achievement crowns the same
  player the Player Win Rates tab would call #1, not a second opinion
  computed a different way.
- `GET /deck-win-rates` — games/wins/win-rate per deck, and per player
  (subtotal), scoped to the current season. Used by the Discord scripts
  (`scripts/discord_report.py`).
- `GET /achievements?season=<id>` — season standings for the achievement
  list (28 as of this writing; see `ACHIEVEMENTS` in `relay.js`) computed
  from `game_event_stats`, `game_results`, and (for Most Likely to Win)
  `computeRankingsData`'s Player Adjusted Win Rate. `season` defaults to the most
  recent season. Winners are withheld (`winner: null` for everything,
  `seasonActive: true` in the response) while that season is still being
  played, and revealed once it's closed (`POST /seasons/close`) or
  playgroup.gg's active league moves on. The first read of a finished
  season also locks its winners and runner-ups into `season_awards` for
  good. An exact tie is shared: `winners` lists everyone who won that
  trophy (`winner` is just the first, for older clients), and
  `season_awards` holds one row per winner. A tie for a podium place uses
  it up, so two players sharing 1st means no 2nd-place trophy. Powers the
  Trophies tab's Season Standings view.
- `GET /season-video-data?season=<id>` — everything the closing-ceremony
  video shows for one season. `X-Internal-Key` only (403 for everyone else,
  signed in or not); 409 until that season's trophies are locked in. Read by
  `.github/workflows/season-video.yml`, which the relay starts when it locks
  a season's trophies. See `season-video/README.md`.
- `POST /season-announce?season=<id>` — sends a finished season's winners
  post to Discord again. `X-Internal-Key` only. Normally nobody needs it:
  the post goes out by itself when the season's trophies lock in, whether
  that was the Close the Season button or the next league starting. To
  resend by hand: Actions tab → Announce Season Winners → Run workflow.
- `POST /achievements/backfill[?force=true][&season=<id>][&after=<game id>]`
  — one-time (safe-to-rerun) pass that fills in `game_event_stats` (plus
  `games.duration_seconds`/`total_rounds` and the league Elo on
  `game_results`) for games logged before those existed, by re-fetching
  each one's event log from playgroup.gg. Only ever touches one season:
  `season` if given, otherwise the current one. Capped per call
  (`MAX_EVENT_STATS_BACKFILL_PER_RUN`); call again if the response says
  `remaining: true`, passing its `nextAfter` as `after`. `force=true`
  reprocesses every game in the season regardless of whether it already
  has a stats row — needed whenever a new column gets added to what's
  captured, since the default run only looks at games with no row at all.
- `POST /achievements/backfill-runner-ups[?dryRun=true]` — fills the
  runner-up columns on `season_awards` rows locked in before those columns
  existed. Safe to rerun: it only touches rows that have no runner-up yet
  and never changes a winner. A row whose stored winner no longer matches
  today's data is reported as `winner-mismatch` and skipped rather than
  guessed at. `dryRun=true` returns the per-row report without writing.
- `GET /trophy-case?player=<id>` — one player's Trophy Case across every
  closed season, read from `season_awards` (`player` defaults to the
  signed-in player). One slot per current achievement, each with
  `category` (its shelf), `won`/`count`, `history` (every season won, with
  its value and `sharedWith`, the names of any co-winners), `holders` (how many players have ever won it), `runnerUp`
  (locked slots only: the latest season this player finished second, and
  who won), `status` (`new`/`defending`/`dethroned`, comparing the two most
  recent closed seasons; `null` until there are two), and `pinned`. Also
  returns `categories` (shelf order and labels), `pins`, and
  `mintedSeasonCount`. Rows for retired achievements are ignored.
- `GET /trophy-leaderboard` — Most Decorated: every player (except the
  ones excluded from trophies) ranked by distinct trophies held across
  every closed season, then total wins counting repeats, then name.
  Players tied on both share a rank.
- `POST /trophy-case/pins` — body `{achievementIds}`, up to 3. Replaces
  the signed-in player's pinned trophies, shown next to their name on
  Player Win Rates. Always writes the caller's own pins (any player id in
  the body is ignored), and only for trophies they've won: 400 for more
  than 3, duplicates, or unknown/retired ids; 403 for a trophy they
  haven't won. `GET /players` returns each player's `pinnedTrophies`.
- `POST /seasons/close` — closes the current season, resolved the same way
  as `POST /games` (never taken from the client). Locks its trophies into
  `season_awards` right away and fires the "Season X Winners" Discord
  post (best effort; see `SEASON_ANNOUNCE_API_KEY`). Closing an
  already-closed season is a no-op. `GET /debug/season-winners?season=<id>`
  returns that post's exact text without sending it or locking anything
  in.
- `POST /games` — logs a game: resolves the season from playgroup.gg's
  *current* active league (never trusted from the client, auto-creating a
  season the first time a league is seen), resolves each participant's
  player/deck by exact name match, computes and stores every per-game
  formula value, then fires the `post-discord` dispatch (fire-and-forget)
  described below. Also fires a second fire-and-forget task that fetches
  this game's event log from playgroup.gg and stores its `game_event_stats`
  row (see `GET /achievements` above) — a failure there never fails the
  game submission itself.
- `POST /roster` — adds a new player (with their starting decks) and/or
  new decks for existing players, in one combined write.
- `POST /players/active` — admin only. `{playerId, active}` hides or brings
  back a player; `{playgroupUserId, active: true}` adds a playgroup.gg member
  the app doesn't have yet as an active player with no decks.
- `GET /table[?v=<version>]` — the one shared Set Up Pod table, masked for
  whoever's asking: a seat's deck is only included for that seat's own
  player, whoever picked it, or everyone once the pod has passed. Answers
  `204` when `v` already matches the current version, which is what each
  phone's poll sends. A table untouched for 12 hours reads as empty.
- `POST /table` — body `{op, ...}`, one change to the shared table:
  `seat`/`unseat` `{playerId}`, `pick` `{playerId, deckId}`, `check` (runs
  the power-spread check here, not on a phone, so no phone ever needs
  anyone else's deck), `clear`, and `undo` `{token}` (for `unseat`/`clear`,
  only while nothing else has changed since). Replies with the fresh masked
  table. A seat whose player picked their own deck is theirs: `pick` and
  `unseat` on it from anyone else answer `403` (fill-ins stay open). Stored as one JSON row in `live_table`, written under an
  optimistic lock on its `version`.
- `GET /deck-builder/candidates?commander=<name>&bracket=<1-5>` — Build a
  Deck's inputs: EDHREC's cards for that commander measured among decks at
  that bracket (`json.edhrec.com/pages/commanders/<slug>/<bracket>.json`),
  the bracket's average-deck shape and basic land split, each card's
  Scryfall oracle id/type/price/Game Changer flag, and which of them the
  signed-in player owns. That last part comes from archidekt-trading-app's
  `POST /api/internal/collection-match` (needs `COLLECTION_BRIDGE_KEY`, see
  below). The EDHREC + Scryfall part is cached in `DECK_CACHE` for a week
  per commander + bracket; ownership is read fresh every time. Answers
  `{reason: "no-edhrec"}` for a commander EDHREC has no page for (not
  cached). Without the secret, or if the trading app is down, the deck
  still builds and `collection` says `{connected: false, reason}`.
  Each candidate also carries `massLandDenial` and `extraTurn`, from the
  Scryfall Tagger searches `otag:mass-land-denial` and `otag:extra-turn`
  (one set of searches for every commander, kept in `DECK_CACHE` under
  `deckbuilder:tags:v1` for a week). If Scryfall can't be searched the
  answer says `tagsChecked: false`, isn't cached, and the page shows those
  two bracket checks as "not checked". The candidates cache key is
  `deckbuilder:v4:<slug>:<bracket>` (v1 entries lacked the flags, v2 the
  commander's `cmc`, v3 the roles).

  Each candidate also carries `roles` (any of `ramp`, `draw`, `removal`,
  `wipe`, `protection`) and `edhrecRank`, which Build a Deck uses to fill
  role minimums. Roles come from the Scryfall Tagger searches `otag:ramp`,
  `otag:draw`, `otag:removal`, `otag:board-wipe` and `otag:protection`,
  each limited to the commander's color identity (`id<=…
  f:commander`). The full results are too big to page through (five-color
  removal alone is ~6,200 cards), so each search is ordered by EDHREC rank
  and only its first 4 pages are read. Each role is kept in `DECK_CACHE`
  under `deckbuilder:roles:v2:<identity>:<role>` for a week, and a build
  fetches at most 8 role pages (two roles), so a colour identity's five
  roles fill in over about three builds. A role not fetched yet, or a
  candidate ranked past the last card read, gets the role from keyword rules
  on its oracle text instead (`DECK_BUILDER_ROLE_KEYWORDS`). The answer's
  `roleStats` counts how many card-role answers came from each. Candidates
  are cached only once all five roles are in (`rolesFromTagger`).

  **Scryfall rate limits.** On 2026-11-05 a cold build sent ~25 Scryfall
  requests in a row (all 20 role pages at once). Scryfall answered 429, the
  card lookup every build needs failed, and every retry repeated the burst.
  The relay was rolled back while it was fixed. Now:
  - the card lookup (`/cards/collection`) runs first, right after EDHREC,
    and retries a 429 twice;
  - the optional searches (bracket tags, roles) come after it, retry once,
    and on a 429 that survives start a two-minute backoff (in the isolate,
    and as `deckbuilder:scryfall-backoff` in KV for the others) during which
    they're skipped and keywords stand in;
  - all Scryfall calls go through `scryfallFetch`, 100 ms apart.

  A cold build now makes at most ~14 Scryfall requests (~19 subrequests
  in all).
- `POST /deck-builder/collection-picks` — Build a Deck's "What are you
  looking for?" box looking past EDHREC's list into the signed-in player's
  own collection. Body: `{request, commanders, colorIdentity, bracket, roles,
  deck: [{oracleId, name, roles}], exclude: [oracleIds]}`.
  1. **Search tags:** the roles become Archidekt tags (draw → `draw`,
     `card advantage`; wipes → `sweeper`, …), and other words in the
     request ("tokens", "lifegain") are tried as tags too.
  2. **Collection search:** archidekt-trading-app's
     `POST /api/internal/collection-search` (same `COLLECTION_BRIDGE_KEY`)
     returns the player's matching cards in the commander's colours, up to
     60, leaving out the deck and EDHREC's candidates.
  3. **AI picks:** **Workers AI** (`env.AI`, the `[ai]` binding in
     `wrangler.toml`; model `@cf/meta/llama-3.3-70b-instruct-fp8-fast` in
     JSON mode) picks up to 6, with a reason and a deck card to replace.
  4. **Validation:** every pick must be on the shortlist, every replacement
     in the deck. Scryfall confirms legality and colour identity, and
     supplies type, price, Game Changer and roles. The bracket rules are
     applied in the page.

  The answer is `{checked: true, source: "ai" | "tags", picks: [...]}`.
  Without the AI (an error, or an answer that doesn't fit the schema), the
  best tag matches come back with `source: "tags"`. Not linked, nothing to
  search, or the trading app down give `{checked: false, reason}`.

  **Cost:** a call is ~5k tokens in and ~600 out, about 260 neurons. Workers
  AI's free 10,000 neurons a day covers ~35–40 such builds. On the Workers
  Free plan, calls past that fail (and fall back to tags) rather than being
  billed.
- **Themes:** every answer carries `themes`, the commander's EDHREC themes
  at that bracket from the page's `tag_counts`. That's at most 10, most
  decks first, each seen in at least 5 decks (`deckBuilderThemes`).
  - **Building toward one:** pass `theme=<slug>`. Checked on json.edhrec.com
    (Nov 2026) for five commanders, a pair and a Background pair, in every
    bracket, the theme page is `commanders/<slug>/<bracket>/<theme>.json`
    (bracket before theme; the other way round is 403), with the matching
    `average-decks/<slug>/<bracket>/<theme>.json`.
  - **Empty bracket pages:** where no deck at that bracket has the theme,
    the page still answers 200 but with no card lists (e.g. Wilson + Raised
    by Giants, cEDH, Voltron). Then the all-brackets theme page
    `commanders/<slug>/<theme>.json` is used, with `theme.source:
    "all-brackets"`. The page warns about this, and `deck-builder.js` still
    applies the bracket's rules.
  - **No such theme:** if neither page has cards, the answer is
    `{reason: "no-edhrec-theme"}`.
  - **Cache key:** a theme gets its own key (`…:<bracket>:theme=<slug>`).
    The key without a theme is unchanged; answers cached before themes
    existed get their `themes` from one extra EDHREC request, with no
    Scryfall requests, rather than a cache version bump.
- **Commander pairs:** `GET /deck-builder/candidates` also takes
  `commander2` (Partner, Partner with, the `Partner—…` groups, a Background,
  a Doctor and companion).
  - **Which page:** it reads EDHREC's page for the pair, named
    `<first>-<second>`. Checked on 14 real pairs (Nov 2026), EDHREC's order
    is: the creature before its Background, the Doctor before the companion,
    otherwise alphabetical by slug. The page sends the pair in that order
    (`pairOrder` in `deck-builder.js`). The other order answers 200 with only
    `{"redirect": "/commanders/<real order>/<bracket>"}`, and `edhrecJson`
    follows one such redirect (same kind of page only) as a safety net.
  - **What comes back:** both commanders are looked up by name in the same
    Scryfall request as the candidates and left out of the candidates. The
    answer carries `commanders` (both) as well as `commander` (the first).
    The page builds 98 cards with basics from the pair's combined colours.
  - **Cache key:** `deckbuilder:v4:<slugA>+<slugB>:<bracket>`, slugs sorted,
    so either order hits it. Single-commander keys and shape are unchanged:
    an older cached answer without `commanders` still builds.
  - **No page for the pair:** the answer is `{reason: "no-edhrec-pair"}`,
    and the page offers to build from the first commander's own page
    (`pairFallback=1`). That's still a two-commander deck, with
    `pairSource: "first-commander"` and its own cache key (`…~first`).
  - **Unknown name:** a name Scryfall doesn't know gives
    `{reason: "unknown-commander", missing}`.
- `POST /deck-builder/combos` — Build a Deck's two-card combo check. Body
  `{commander, cards: [names]}` (at most 120 names). Asks Commander
  Spellbook's `POST https://backend.commanderspellbook.com/find-my-combos`
  and answers `{checked: true, combos: [{id, cards: [a, b], produces,
  bracketTag, url}]}` with only the combos made of exactly
  two cards and nothing else ("requires" empty). Spellbook down, slow (15 s
  timeout) or answering in a shape it doesn't recognise gives `{checked:
  false, reason}`, which the page shows as "not checked", never as passing.
  Not cached. No key needed.
- `POST /decks/bracket-check` — the bracket check ("Bracket check" in
  `relay.js`). `{deckId}` reads that deck's Archidekt list now and stores the
  result in `deck_bracket_checks`; `{urls: [...]}` (at most 5) checks lists
  that aren't in the app yet and stores nothing. Each check is one Archidekt
  request and one Commander Spellbook request, no keys. Also run when a deck
  is picked for the pod, before the spread is judged, and by the hourly job
  (4 decks a run, each about once a day).
  - **What sets the floor:** Game Changers (1+ → 3, 4+ → 4, 7+ → 5), fast
    mana (1+ → 4, 4+ → 5), and infinite two-card
    combos (→ 4; Spellbook's own bracket isn't used). Mass land denial and several
    extra-turn cards are reported, never enforced.
  - **How it's applied:** when decks are read (`applyBracketFloor`), never
    written to `decks.bracket`. A failed check keeps the last good result.
  - **Which list:** the deck's playgroup.gg decklist link, else the Archidekt
    deck it's linked to in the Decks tab (`deck_archidekt_links`, written by
    `POST /my-decks/link`; needs `migration_2027_01_deck_archidekt_links.sql`).
  - Needs `migration_2027_01_deck_bracket_checks.sql` run first; without it
    nothing is checked, and everything else works as before.

## Updating an already-deployed Worker (new code only, no new bindings)

1. Go to https://dash.cloudflare.com → **Workers & Pages** → your Worker
   (`mtg-pod-validator-relay`) → **Edit code**
2. Replace everything with the current contents of `relay.js` from this
   folder → **Deploy**

Or from the command line, from this folder: `npx wrangler deploy`.

That's it for any change that's just new endpoint logic — no new secrets,
no new bindings, same `DECK_CACHE`/`DB` bindings as before.

### Decks tab: stored deck copies and the hourly job (Nov 2026)

The Decks tab keeps a copy of each Archidekt deck a player opens in D1
(`deck_snapshots`), so a deck opens at once and is re-read in the
background only when Archidekt says it changed. Deploying that needs two
things the dashboard's **Edit code** path doesn't do, so use the command
line, from this folder, in this order:

1. `npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2026_11_deck_snapshots.sql`
   (a new table only; nothing existing changes).
2. `npx wrangler deploy` — this also registers the hourly cron from
   `wrangler.toml` (`[triggers]`), which re-reads the three oldest copies
   over 20 hours old each hour (`refreshDeckSnapshots` in `relay.js`).
   Check it under the Worker's **Settings → Triggers**.

## Fresh setup (if starting from scratch)

1. **GitHub token**: https://github.com/settings/personal-access-tokens/new
   → Resource owner: your account → Repository access: only
   `mtg-pod-validator` → Permissions → Contents: Read and write → Generate.
2. **playgroup.gg token**: playgroup.gg → Account Settings → API keys →
   create one.
3. **Deploy**: Cloudflare dashboard → Workers & Pages → Create → Worker →
   Start with Hello World → paste in `relay.js` → Deploy.
4. **Secrets**: Worker → Settings → Variables and Secrets (or `npx
   wrangler secret put <NAME>` from this folder) → add the secrets listed at
   the top of this file:
   - `GITHUB_TOKEN` (step 1) and `PLAYGROUP_API_KEY` (step 2).
   - `DISCORD_CLIENT_SECRET` — Discord Developer Portal → your application
     → OAuth2 → Client Secret.
   - `INTERNAL_API_KEY` — any random string. Set the same value as the
     `RELAY_INTERNAL_KEY` GitHub repo secret.
   - `SEASON_ANNOUNCE_API_KEY` — any random string. Set the same value on
     archidekt-trading-app's Pages project (`npx wrangler pages secret put
     SEASON_ANNOUNCE_API_KEY --project-name archidekt-trading-app`).
   - `COLLECTION_BRIDGE_KEY` — any random string. Set the same value on
     archidekt-trading-app's Pages project (`npx wrangler pages secret put
     COLLECTION_BRIDGE_KEY --project-name archidekt-trading-app`). Lets
     Build a Deck read the player's Archidekt collection.
   - `DECK_BRIDGE_KEY` — any random string. Set the same value on
     archidekt-trading-app's Pages project (`npx wrangler pages secret put
     DECK_BRIDGE_KEY --project-name archidekt-trading-app`). Lets My Decks
     list, read and link the player's Archidekt decks, and lets Build a
     Deck / My Decks **create a new** Archidekt deck (`/my-decks*`,
     `/archidekt/*`). Its own key because it can write to Archidekt; it
     never edits or deletes an existing deck. Unset, My Decks still lists
     pod decks and records but says Archidekt isn't switched on.
5. **KV namespace**: **Workers & Pages** → **KV** → **Create a namespace**
   (e.g. `mtg-pod-validator-cache`) → bind it to the Worker under
   **Settings** → **Bindings**, variable name exactly `DECK_CACHE`.
6. **D1 database**: `npx wrangler d1 create mtg-pod-validator-db`, bind it
   under **Settings** → **Bindings** as a D1 database, variable name
   exactly `DB`, then apply the schema:
   `npx wrangler d1 execute mtg-pod-validator-db --remote --file=schema.sql`.
7. Copy the Worker's `workers.dev` URL and hand it back so it can be wired
   into `app.js` (`RELAY_BASE_URL`).

## Discord posting after a game is added

`POST /games` fires a `post-discord` `repository_dispatch` after a
successful write (fire-and-forget via `ctx.waitUntil` — it doesn't block
the response, and a dispatch failure doesn't undo the already-written
game). That triggers `.github/workflows/post-discord-live.yml`, which posts
four messages to Discord: a "Season N · Game M" announcement, then a
screenshot each of the player rankings, Current Deck Strength, and Deck
Win Rates (see `scripts/post_to_discord.py` — rendered as images with
matplotlib, not plain text, since a ~74-row wall of text was unreadable in
practice; data read live from this Worker's `/players`, `/games`, and
`/deck-win-rates`, not from a file). Needs two GitHub repo secrets:
`SEASON_STAT_WEBHOOK` (Discord: channel → Edit Channel → Integrations →
Webhooks → New Webhook → Copy Webhook URL) and `RELAY_INTERNAL_KEY` (the
same value as the Worker's `INTERNAL_API_KEY`, so the scripts can read
those endpoints without signing in). Without the webhook, the game still
gets logged either way — only the Discord post fails, silently (logged via
`console.error`, not surfaced to the client).

The channel is meant to always show only the latest game: before posting,
`post_to_discord.py` deletes whatever it posted last time (using the
message IDs saved to `discord_last_post.json`, committed to the repo by
the workflow), then posts the new set and saves their IDs the same way.
To clear the channel entirely without posting a replacement (e.g. to
remove a bad/test post, or tidy up at the end of a season), run the
"Delete Last Discord Post" workflow by hand (Actions tab → select it →
Run workflow, or `gh workflow run delete-last-discord-post.yml`) — it
deletes those four messages and clears the tracking file. A webhook can't
list channel history, so this only works for a post made after this
tracking existed; anything older has to be deleted by hand in Discord.

To (re-)post the current numbers without adding a game (e.g. to refresh
the channel, or recover after the automatic post got interrupted), run the
"Post Discord Update" workflow by hand the same way (`gh workflow run
post-discord-update.yml`) — it runs `post_to_discord.py` directly, which
still deletes whatever was posted last time first.

Every time the live webhook (`SEASON_STAT_WEBHOOK`) gets posted to --
from either workflow -- a second, permanent copy also goes to a separate
archive channel: a "Season N · Game M is now archived" banner and the
same three screenshots, via `scripts/post_to_discord_archive.py`. Nothing
here is ever deleted, so the channel builds up one full record per game
over time. Needs its own secret, `SEASON_ARCHIVE_WEBHOOK`, set up the
same way as `SEASON_STAT_WEBHOOK` but pointed at whichever channel should
hold the archive. Both scripts share their table-building/posting logic
in `scripts/discord_report.py` — they only differ in webhook, banner
text, and whether anything gets deleted first.

The rankings screenshot in the live channel also shows a ▲/▼/– trend
column: whether each player's *rank position* moved compared to what the
standings would be without the most recent game (someone passed them, or
they passed someone) -- not raw score movement, since a player's Player
Adjusted Win Rate can shift for reasons (deck-strength-adjusted
probabilities, pod-size weighting) that don't read as "better/worse" the
way a leaderboard position does. Computed fresh from `GET /games` every
time (see `compute_rank_trend` in `scripts/discord_report.py`) by
re-deriving the Player Adjusted Win Rate formula in Python for every game
except the latest one -- no snapshot file, so re-running the same post
twice never falsely shows everyone as "steady." Live-only; the archive
channel is a permanent per-game record where "since last post" isn't a
meaningful thing to show, so its rankings table has no Trend column.

## Notes on scope

- GitHub doesn't offer a narrower permission than "Contents: write" for
  triggering `repository_dispatch`, so that token technically *could* also
  write files directly via GitHub's API. This Worker's own code only ever
  calls the dispatch endpoint. GitHub Apps support finer-grained
  installation tokens than personal access tokens if you want to shrink
  this further later.
- The playgroup.gg key is scoped by playgroup.gg's own account-level API
  key system — it can read whatever your account can read there.
