/**
 * Relay Worker for mtg-pod-validator.
 *
 * Two secrets, each used for exactly one thing:
 *
 * - GET  /playgroup-games -> PLAYGROUP_API_KEY: reads playgroup.gg on the
 *   app's behalf. playgroup.gg has no league field on a game, so active-
 *   league membership is only knowable via a deck's league-scoped ELO
 *   history. Checking every deck ever played (40-70+ and growing every
 *   season) would blow Workers' 50-subrequest limit, and a pure date
 *   cutoff is NOT safe -- confirmed the hard way: casual pickup games with
 *   no league at all can fall inside the season's date range.
 *
 *   So a game's classification (in the active league, or not) is cached in
 *   Workers KV under the active league's ID -- old games are trusted
 *   forever once classified, but a game within RECLASSIFY_WINDOW_MS of
 *   being played gets periodically re-verified (see computePlaygroupGames),
 *   since a human can still reassign or remove its league on playgroup.gg
 *   after the fact. Every run only has to classify/re-verify games in that
 *   small recent set, which after the first few runs is normally just
 *   "whatever was played or corrected since the last check" (usually
 *   0-a few games), not the whole season's history. A hard per-run cap
 *   still protects the subrequest limit during the initial catch-up (or if
 *   a lot happened at once) -- anything left over just gets classified on
 *   the next run.
 *
 *   Commander names (not present on the game/participation payload) are
 *   cached the same way, with a soft expiry, since a deck's commander can
 *   change over time in a way league membership never does.
 *
 *   "Which playgroup.gg accounts map to which tracked player" is read live
 *   from D1's players.playgroup_user_id column (getUserIdToPlayerMap) --
 *   keyed by playgroup.gg's numeric user id, not username, since a
 *   username can change (confirmed the hard way -- a real rename broke
 *   every username-keyed lookup silently). A player written via
 *   POST /roster is picked up on the very next request here, no separate
 *   manual step or redeploy needed. The response's known_players field
 *   carries that out to app.js, so nothing else needs a matching code
 *   change.
 *
 * - GET  /roster-diff -> PLAYGROUP_API_KEY: returns every playgroup member
 *   (not just tracked ones) and every member's full deck list, independent
 *   of games played -- lets the app detect a new player or new deck the
 *   moment it exists on playgroup.gg, not just after a game gets logged.
 *   This Worker doesn't diff anything itself -- same division of labor as
 *   /playgroup-games: raw playgroup.gg data here, comparison against
 *   what's already in D1 happens client-side in app.js.
 *
 * - GET  /debug/game?id=<game_id>[&events=true] -> PLAYGROUP_API_KEY: raw
 *   pass-through of one game exactly as playgroup.gg returns it, no
 *   filtering or classification. Not used by the app -- a manual
 *   debugging aid for inspecting a specific game.
 *
 * - GET  /players, /games, /rankings, /deck-win-rates -> DB (D1): reads
 *   from the D1 database that replaced deck-strength.xlsx as this app's
 *   source of truth (see cloudflare-worker/schema.sql). app.js reads
 *   /players and /games directly; /rankings and /deck-win-rates exist for
 *   other consumers (Discord scripts use /deck-win-rates; /rankings is
 *   currently unused -- and unlike the others, unscoped by season, so
 *   don't reach for it without fixing that first if something ever does).
 *
 * - POST /games, POST /roster -> DB (D1) + GITHUB_TOKEN: app.js's actual
 *   submit paths (Games to Update / Update the App) -- writes straight to
 *   D1, no GitHub Actions round trip. (An earlier version of this Worker
 *   wrote by dispatching a repository_dispatch event to GitHub Actions,
 *   which edited deck-strength.xlsx directly; that whole pipeline, and
 *   the scripts/workflows it depended on, is gone -- see git history if
 *   you need it.) POST /games resolves the season from playgroup.gg's
 *   *current* active league itself (never trusted from the client),
 *   auto-creating one the first time a league is seen -- starting a new
 *   league in playgroup.gg is what starts a new season here, the moment
 *   its first game is submitted, no separate manual step. After a
 *   successful write, it also fires a "post-discord" repository_dispatch
 *   (best-effort, see dispatchGithubEvent) that triggers
 *   post-discord-live.yml, which reads the new game straight back out of
 *   D1 and posts the rankings/deck-strength/win-rate screenshots -- see
 *   scripts/discord_report.py.
 *
 * - POST /seasons/close, on an actual (non-idempotent-repeat) close, also
 *   best-effort fires a "Season X Winners" Discord announcement -- see
 *   announceSeasonWinners. Rather than holding its own copy of a Discord
 *   bot token, this Worker calls a narrow, shared-secret-gated endpoint
 *   (SEASON_ANNOUNCE_API_KEY) on the separate archidekt-trading-app
 *   Worker, which already owns the real bot token ("Tonk Tonk").
 *
 * - Every route requires a valid Discord session (see requireSession)
 *   except the three that manage the session itself: GET
 *   /auth/discord/callback -> DISCORD_CLIENT_SECRET completes the OAuth
 *   handshake app.js starts by sending the browser to Discord's own
 *   /oauth2/authorize (see DISCORD_CLIENT_ID) -- exchanges the returned
 *   code for a Discord identity, matches it against players.discord_user_id
 *   (linked manually per player, not self-serve), and mints a session
 *   token in DECK_CACHE; POST /auth/logout invalidates one; GET /auth/me
 *   lets app.js confirm a stored token's still good. This is checked once
 *   in the fetch handler's dispatcher, not per-route, so a signed-out
 *   request never reaches any handler -- including reads (GET /players,
 *   /games, etc.), not just writes. A signed-in pod member can write any
 *   of the five write endpoints for any deck/player, not just their own;
 *   there's no per-owner restriction on shared pod data. The one
 *   own-player-only write is POST /trophy-case/pins, which only ever sets
 *   the caller's own pinned trophies. One narrow exception: GET
 *   /players, /games, and /deck-win-rates also accept an X-Internal-Key
 *   header matching INTERNAL_API_KEY in place of a session (and
 *   /season-video-data and /season-announce accept only that) -- that's
 *   scripts/discord_report.py calling in from GitHub Actions
 *   (post-discord-live.yml), which has no Discord account of its own.
 *
 * Deploy with: wrangler deploy
 * Secrets:     wrangler secret put GITHUB_TOKEN
 *              wrangler secret put PLAYGROUP_API_KEY
 *              wrangler secret put DISCORD_CLIENT_SECRET
 *              wrangler secret put INTERNAL_API_KEY
 *              wrangler secret put SEASON_ANNOUNCE_API_KEY
 *              wrangler secret put POD_BRIDGE_KEY   (shared with archidekt-trading-app: GET /internal/player-decks)
 *              wrangler secret put COLLECTION_BRIDGE_KEY   (shared with archidekt-trading-app: its
 *                POST /api/internal/collection-match, called by GET /deck-builder/candidates)
 *              wrangler secret put DECK_BRIDGE_KEY   (shared with archidekt-trading-app: its deck
 *                bridge, POST /api/internal/archidekt-*, behind /my-decks* and /archidekt/*)
 *              wrangler secret put POD_VOTE_KEY   (shared with archidekt-trading-app: its
 *                POST /api/internal/pod-vote/*, the proposal polls in the Discord vote channel
 *                and the "new pod vote" DMs; unset = proposals vote in the app only)
 * Outside APIs, no keys: EDHREC + Scryfall (GET /deck-builder/candidates),
 *              Commander Spellbook (POST /deck-builder/combos, bracket check),
 *              Archidekt's public deck API (bracket check)
 * Cron:        hourly (wrangler.toml [triggers]) -- refreshDeckSnapshots, the Decks
 *              tab's stored deck copies, and refreshBracketChecks
 *              every minute -- runProposalReminders, vote-deadline reminder DMs
 *              every 5 minutes -- runProposalPollSync, the Discord proposal polls
 *                (and, at most every 30 minutes, the #pod_rules mirror)
 * Bindings:    KV namespace bound as DECK_CACHE
 *              D1 database bound as DB
 */

const GITHUB_OWNER = "shuurit";
const GITHUB_REPO = "mtg-pod-validator";
const ALLOWED_ORIGIN = "https://shuurit.github.io";

// Base URL for the separate archidekt-trading-app Worker's Tonk Tonk bot --
// see announceSeasonWinners below. Cross-Worker call, not a shared bot
// token: keeps DISCORD_BOT_TOKEN in exactly one place (that repo's own
// Worker) and grants this app only a narrow "post this one message"
// capability via SEASON_ANNOUNCE_API_KEY -- same reasoning INTERNAL_API_KEY
// already established for the opposite direction (scripts/discord_report.py
// calling into *this* Worker).
const ARCHIDEKT_TRADING_APP_BASE_URL = "https://archidekt-trading-app.pages.dev";

// A single misbehaving client (confirmed via Cloudflare's request log: one
// IP firing /playgroup-games and /roster-diff repeatedly within the same
// second) can blow the KV daily write budget in minutes even though those
// endpoints are cheap individually -- see computePlaygroupGames. This is a
// per-IP budget, not a "one request at a time" lock, so a few players
// refreshing at once from the same home network never trips it; it only
// stops the kind of many-requests-per-second burst a script produces.
// Cache API (not KV) on purpose -- it doesn't count against the same daily
// operation budget this exists to protect.
const RATE_LIMIT_MAX_REQUESTS = 20;
const RATE_LIMIT_WINDOW_SECONDS = 15;

const PLAYGROUP_ID = 51996;
const PLAYGROUP_API_BASE = "https://playgroup.gg/api/public/v1";
// Hard per-run caps so a cold cache (or a big backlog) can never exceed
// Workers' 50-subrequest limit. Fixed overhead is 3 calls (/me, playgroups,
// games list), so these two caps must sum to well under 47.
const MAX_DECK_CHECKS_PER_RUN = 32;
const MAX_COMMANDER_LOOKUPS_PER_RUN = 12;
const COMMANDER_NAME_MAX_AGE_MS = 21 * 24 * 60 * 60 * 1000; // 21 days

// POST /achievements/backfill's own per-run cap, same reasoning as the two
// above. Each game is one pgFetch for its event log plus one elo_history
// call per deck not already fetched this run (getLeagueEloHistory's
// cache) -- 12 games of a ~15-deck league stays under Workers'
// 50-subrequest limit. Capped so this stays callable again rather than
// assuming the whole backlog always fits in one run.
const MAX_EVENT_STATS_BACKFILL_PER_RUN = 12;

// See computePlaygroupGames -- a game's league classification is trusted
// forever once it's older than this, but stays open to correction while
// still within it (re-verified at most once per RECLASSIFY_MIN_INTERVAL_MS).
const RECLASSIFY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
const RECLASSIFY_MIN_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

// /roster-diff: one call for the member list, one more per member for their
// deck list -- unlike league classification this isn't expensive to derive
// (no per-game history needed), just a generous cap. Deliberately
// uncached (see handleRosterDiff) -- this endpoint exists specifically to
// answer "is there anything new on playgroup.gg right now," so a cached
// answer defeats its own purpose. A small playgroup (a handful of members)
// makes this cheap enough to run fresh on every request.
const MAX_MEMBER_DECK_LOOKUPS_PER_RUN = 40;

// getActiveLeagueId's two sequential playgroup.gg calls (/me, then
// /users/{id}/playgroups) measured ~1.6s combined in production --
// dominating the total time of every endpoint that calls it
// (/playgroup-games, /roster-diff, POST /games' resolveSeasonId). The
// active league only actually changes when a season rolls over on
// playgroup.gg's end, weeks apart -- a cache window this short is
// effectively free correctness-wise, while cutting that 1.6s to ~0 for
// any request that lands within it of another. 60s, not the 45s
// originally intended -- Workers KV rejects any expirationTtl below 60
// (confirmed the hard way: every write 400'd, which took down every
// endpoint that calls getActiveLeagueId until this was caught).
const ACTIVE_LEAGUE_CACHE_KEY = "active_league";
const ACTIVE_LEAGUE_CACHE_TTL_SECONDS = 60;

// Discord OAuth sign-in -- see requireSession below. Client ID is public
// (it's part of the login URL app.js sends users to), so it's a plain
// constant here same as PLAYGROUP_ID; the Client Secret never appears in
// this file, only as the DISCORD_CLIENT_SECRET Worker secret, since only
// the token-exchange step (handleDiscordCallback) needs it.
const DISCORD_CLIENT_ID = "1539751888294256721";
const DISCORD_REDIRECT_URI = "https://mtg-pod-validator-relay.mattdomi18.workers.dev/auth/discord/callback";
const APP_URL = "https://shuurit.github.io/mtg-pod-validator/";
// Long-lived on purpose -- this is a small trusted playgroup signing in on
// their own devices, not a public app; the tradeoff is convenience (no
// re-auth every few days) against a stolen/leaked token staying valid
// longer, which is an acceptable trade here. Stored in the same DECK_CACHE
// KV namespace as everything else (see requireSession), just a different
// key prefix -- no new binding needed.
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    // Authorization added alongside Content-Type once write requests
    // started carrying a session bearer token (see requireSession) -- a
    // browser's CORS preflight rejects any request header not explicitly
    // listed here, silently blocking every authenticated write client-side
    // even though the exact same request works fine via curl (which skips
    // CORS preflight entirely -- confirmed the hard way testing this).
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function jsonResponse(body, status, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(), "Content-Type": "application/json", ...(extraHeaders || {}) },
  });
}

function pgFetch(path, env) {
  return fetch(`${PLAYGROUP_API_BASE}${path}`, {
    headers: {
      "Authorization": `Bearer ${env.PLAYGROUP_API_KEY}`,
      "User-Agent": "mtg-pod-validator-relay",
    },
  });
}

// Fixed-window counter per client IP, stored in the edge Cache API (keyed
// by a synthetic same-colo URL, never a real route) instead of KV. Not
// perfectly precise -- read-then-write has a small race under concurrent
// requests, and the cache is per-colo rather than globally consistent --
// but neither matters for what this defends against: it only needs to
// notice "way more requests than any real usage pattern, from one IP,
// fast" and start returning 429s, not enforce an exact global count.
//
// The cache key includes the current time bucket (Date.now() divided into
// RATE_LIMIT_WINDOW_SECONDS-wide slots), not just the IP -- an earlier
// version keyed on IP alone and refreshed that single entry's max-age on
// every write, which meant a real, continuously-active client (a person
// actually using the app, or the app's own background refreshes) kept
// re-arming its own TTL faster than it could ever expire, turning a
// 15-second window into an effectively permanent lockout the moment
// traffic ever crossed the threshold once (confirmed the hard way: this
// tripped for a normal deck submission, not a burst). Bucketing by time
// guarantees every IP's count actually returns to 0 at each window
// boundary regardless of how much traffic keeps arriving.
//
// Cloudflare's Cache API only works on Workers reachable through a custom
// domain -- on a plain *.workers.dev deployment like this one currently
// is, cache operations are documented to have no effect, which likely
// means this never actually rate-limits anything right now (fails open
// silently, not something visible in a deploy or a normal request). Fails
// open on an explicit error too, same reasoning as the no-op case: a
// broken or unsupported limiter should never take real traffic down with
// it, it should just stop limiting until a custom domain (or another
// mechanism) restores it.
//
// `opts.key`/`opts.max` let a route count something other than the IP --
// the live table counts per signed-in person (see the router).
async function isRateLimited(request, ctx, opts = {}) {
  try {
    const id = opts.key || request.headers.get("CF-Connecting-IP") || "unknown";
    const max = opts.max || RATE_LIMIT_MAX_REQUESTS;
    const bucket = Math.floor(Date.now() / 1000 / RATE_LIMIT_WINDOW_SECONDS);
    const cache = caches.default;
    const cacheKey = new Request(`https://rate-limit.internal/${id}/${bucket}`);

    const cached = await cache.match(cacheKey);
    const count = cached ? (await cached.json()).count : 0;

    ctx.waitUntil(
      cache.put(
        cacheKey,
        new Response(JSON.stringify({ count: count + 1 }), {
          headers: { "Cache-Control": `max-age=${RATE_LIMIT_WINDOW_SECONDS}` },
        })
      ).catch(() => {})
    );

    return count + 1 > max;
  } catch {
    return false;
  }
}

// The live table's rate-limit key: a short hash of the bearer token, so the
// token itself never ends up in a cache key. Falls back to the IP when
// there's no token (the request is about to 401 anyway).
async function tableRateLimitKey(request) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/);
  if (!match) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1]));
  const hex = [...new Uint8Array(digest)].slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
  return `table-${hex}`;
}

async function kvGetJson(env, key, fallback) {
  const raw = await env.DECK_CACHE.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

// Every write endpoint's identity check -- reads `Authorization: Bearer
// <token>`, looks up `session:<token>` in the same DECK_CACHE KV namespace
// handleDiscordCallback wrote it into, and returns the stored
// {playerId, discordUserId, username}, or null if the header's missing or
// the token doesn't resolve to anything (never set, or expired past
// SESSION_TTL_SECONDS -- KV's own expirationTtl handles that, nothing here
// needs to check an expiry itself). username here is the Discord display
// name captured at sign-in time (see handleDiscordCallback), not
// players.name -- only playerId is ever used to attribute a write.
async function requireSession(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/);
  if (!match) return null;
  return kvGetJson(env, `session:${match[1]}`, null);
}

// Read from players.is_admin on every call rather than stored in the
// session, so granting or removing admin takes effect immediately instead
// of after a 30-day session expires.
async function isAdmin(env, session) {
  if (!session || !session.playerId) return false;
  const row = await env.DB.prepare("SELECT is_admin FROM players WHERE id = ?").bind(session.playerId).first();
  return !!(row && row.is_admin);
}

// Whether the signed-in player counts as a voting member -- same
// population as every player list (playgroup-linked and active).
async function isActiveMember(env, playerId) {
  const row = await env.DB.prepare(
    "SELECT id FROM players WHERE id = ? AND playgroup_user_id IS NOT NULL AND active = 1"
  ).bind(playerId).first();
  return !!row;
}

// Fires a GitHub repository_dispatch event. Only one caller now
// (handleGamesWrite's "post-discord" dispatch) -- this used to also
// back the add-game/roster-update GitHub-dispatch endpoints, removed in
// the D1 migration's decommission pass along with the workflows/scripts
// they triggered. Returns null on success, or an error string on
// failure; post-discord treats that as best-effort (see its own
// comment) rather than failing the request.
async function dispatchGithubEvent(env, eventType, payload) {
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/dispatches`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "User-Agent": "mtg-pod-validator-relay",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ event_type: eventType, client_payload: payload || {} }),
    }
  );
  if (res.status !== 204) {
    return await res.text();
  }
  return null;
}

// isValidGamePayload/isValidRosterUpdatePayload validate POST /games and
// POST /roster below -- the GitHub-dispatch endpoints these originally
// validated for (POST / and POST /apply-roster-update) are gone (see the
// D1 migration; nothing has called them since app.js's Phase 4 cutover),
// but the D1 write endpoints reuse the same payload shapes app.js already
// builds, so the validators moved over with them rather than being
// duplicated.

function isValidGamePayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (typeof payload.date !== "string") return false;
  if (typeof payload.podSize !== "number") return false;
  if (!Array.isArray(payload.participants)) return false;
  if (payload.participants.length !== payload.podSize) return false;
  const requiredFields = [
    "player", "commander", "strength", "result", "place", "knockouts",
    "tov", "popOff", "disruptions", "recoveries", "gamesClearlyBehind", "bracket",
  ];
  if (payload.landDenial !== undefined && typeof payload.landDenial !== "boolean") return false;
  return payload.participants.every(p =>
    p && typeof p === "object" && requiredFields.every(f => f in p)
  );
}

// How much a game won by a bracket 4 deck's land denial counts, for
// everyone in it, relative to a normal game: half as much ranking (PAWR)
// gained or lost, and every deck's strength only moves halfway toward that
// game's result. Same constant as LAND_DENIAL_WEIGHT in app.js and
// scripts/discord_report.py -- change all three together.
const LAND_DENIAL_WEIGHT = 0.5;

function gameWeight(landDenial) {
  return landDenial ? LAND_DENIAL_WEIGHT : 1;
}

function isValidRosterUpdatePayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  const newPlayers = payload.newPlayers || [];
  const newDecks = payload.newDecksForExisting || [];
  if (!Array.isArray(newPlayers) || !Array.isArray(newDecks)) return false;
  if (newPlayers.length === 0 && newDecks.length === 0) return false;

  const validDeck = d =>
    d && typeof d === "object" && typeof d.name === "string" && d.name && typeof d.power === "number" &&
    (d.potentialBracket4 === undefined || typeof d.potentialBracket4 === "boolean") &&
    (d.declaredBracket === undefined || d.declaredBracket === null || validBracket(d.declaredBracket) !== null) &&
    (d.colorIdentity === undefined || d.colorIdentity === null || typeof d.colorIdentity === "string");

  const validNewPlayer = p =>
    p && typeof p === "object" &&
    typeof p.username === "string" && p.username &&
    typeof p.displayName === "string" && p.displayName &&
    Array.isArray(p.decks) && p.decks.length > 0 && p.decks.every(validDeck);

  const validExistingDeck = d =>
    d && typeof d === "object" && typeof d.player === "string" && d.player && validDeck(d);

  return newPlayers.every(validNewPlayer) && newDecks.every(validExistingDeck);
}

function isValidBracketPayload(payload) {
  return !!payload && typeof payload === "object" &&
    typeof payload.deckId === "number" &&
    (payload.bracket === null || (Number.isInteger(payload.bracket) && payload.bracket >= 1 && payload.bracket <= 5));
}

function isValidPotentialBracket4Payload(payload) {
  return !!payload && typeof payload === "object" &&
    typeof payload.deckId === "number" && typeof payload.potentialBracket4 === "boolean";
}

// ---------- GET /auth/discord/callback, POST /auth/logout, GET /auth/me ----------
// See requireSession above for how every write endpoint consumes the
// session this mints. app.js never talks to Discord directly beyond
// sending the user to Discord's own /oauth2/authorize URL (public
// client_id, no secret needed for that step) -- everything below is what
// happens when Discord redirects back here with a one-time code.

// Exchanges the one-time `code` Discord just redirected back with for an
// access token (needs DISCORD_CLIENT_SECRET, so this has to happen here,
// never in the browser), looks up that Discord account's id in `players`,
// and either mints a session or reports that no player is linked yet.
// Discord's CDN URL for a user's avatar -- their own upload if they have
// one, else one of Discord's 6 default avatars, deterministically chosen
// per account (never random) so the same signed-out account always shows
// the same default. Two different formulas depending on whether the
// account is on Discord's newer username system (discriminator "0", no
// legacy #1234 tag) or not -- both documented behavior, not a guess.
function discordAvatarUrl(discordUser) {
  if (discordUser.avatar) {
    return `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png`;
  }
  const index = discordUser.discriminator && discordUser.discriminator !== "0"
    ? Number(discordUser.discriminator) % 5
    : Number(BigInt(discordUser.id) >> 22n) % 6;
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

// Always redirects back to the app -- there's no useful JSON response to
// give a browser mid-OAuth-redirect, and app.js reads the outcome out of
// the URL fragment on load either way.
async function handleDiscordCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  if (!code) {
    return Response.redirect(`${APP_URL}#auth_error=no_code`, 302);
  }

  const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: DISCORD_REDIRECT_URI,
    }),
  });
  if (!tokenRes.ok) {
    return Response.redirect(`${APP_URL}#auth_error=discord_token_exchange_failed`, 302);
  }
  const { access_token } = await tokenRes.json();

  const meRes = await fetch("https://discord.com/api/users/@me", {
    headers: { "Authorization": `Bearer ${access_token}` },
  });
  if (!meRes.ok) {
    return Response.redirect(`${APP_URL}#auth_error=discord_profile_lookup_failed`, 302);
  }
  const discordUser = await meRes.json();

  const player = await env.DB.prepare("SELECT id, name FROM players WHERE discord_user_id = ?")
    .bind(discordUser.id).first();
  if (!player) {
    // Deliberately not auto-created -- see schema.sql's discord_user_id
    // comment: linking is a manual one-time step for this small, stable
    // group, not self-serve. Someone whose Discord isn't linked yet sees a
    // clear "not linked" state in the app rather than a confusing failure.
    return Response.redirect(`${APP_URL}#auth_error=not_linked`, 302);
  }

  const token = crypto.randomUUID();
  await env.DECK_CACHE.put(
    `session:${token}`,
    JSON.stringify({
      playerId: player.id,
      discordUserId: discordUser.id,
      // The Discord identity, not the tracked app name (player.name) --
      // "Signed in as X" should read as "it's really you," which a Discord
      // display name confirms more directly than the roster name someone
      // else could just as easily be signed in under. global_name is
      // Discord's newer display name, null for accounts that never set
      // one; username (the unique handle) always exists as a fallback.
      username: discordUser.global_name || discordUser.username,
      avatarUrl: discordAvatarUrl(discordUser),
    }),
    { expirationTtl: SESSION_TTL_SECONDS }
  );

  // The fragment (#...), not a query string -- a browser never sends the
  // URL fragment back to any server on subsequent requests, so the session
  // token never ends up in a server access log (GitHub Pages' or anyone
  // else's) the way a ?session=... query param would. app.js reads
  // location.hash once on load and immediately strips it.
  return Response.redirect(`${APP_URL}#session=${token}`, 302);
}

async function handleAuthLogout(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/);
  if (match) {
    await env.DECK_CACHE.delete(`session:${match[1]}`);
  }
  return jsonResponse({ ok: true }, 200);
}

// Lets app.js confirm a token from localStorage is still good (and show
// "Signed in as X") on load, without waiting for a write to fail with a
// 401 first.
async function handleAuthMe(request, env) {
  const session = await requireSession(request, env);
  if (!session) {
    return jsonResponse({ error: "Not signed in" }, 401);
  }
  return jsonResponse({
    playerId: session.playerId,
    username: session.username,
    avatarUrl: session.avatarUrl,
    isAdmin: await isAdmin(env, session),
  }, 200);
}

// ---------- POST /games, POST /roster : D1 writes ----------
// app.js's actual submit paths (Games to Update / Update the App) --
// POST / and POST /apply-roster-update above still exist but nothing
// calls them anymore. See the migration plan doc for the full rationale.

// Direct port of computeGameRowFormulas in app.js -- verified exact
// against the spreadsheet's own cached values earlier this session.
function computeGameRowFormulas({ commanderStrength, otherStrengths, result, podSize, knockouts, place, tov, popOff, disruptions, recoveries, gamesClearlyBehind, bracket }) {
  const J = result - (1 / podSize);
  const K = ((knockouts - ((podSize - 1) / podSize)) - (-5 / 6)) / 5;
  const otherAvg = otherStrengths.length ? otherStrengths.reduce((a, b) => a + b, 0) / (podSize - 1) : 0;
  const L = commanderStrength - otherAvg;
  const M = 0.5 + (L * 0.09);
  const N = ((podSize - (place - 1)) / podSize) * (knockouts !== 0 ? (knockouts + podSize) / podSize : 1);
  const O = (N - (1 / 6)) / (10 / 6);
  const Q = result === 1
    ? (((1 - ((tov - 3) / 15)) * 0.5) + 0.5)
    : ((tov / 18) * 0.5);
  const U = disruptions === 0 ? 1 : (recoveries / disruptions);
  const X = (O * 0.3) + (Q * 0.175) + (popOff * 0.175) + (U * 0.175) + ((1 - gamesClearlyBehind) * 0.175) + bracket;
  return { J, K, L, M, N, O, Q, U, X };
}

// Same normalization as normalizeCommanderName/stripAccents in app.js.
// Ported server-side deliberately, not just trusted from the client: this
// is a write path with real referential-integrity consequences (picking
// the wrong deck_id misattributes a real game's stats forever), and the
// accented-commander LOOKUP mismatch found earlier this session happened
// specifically because nothing enforced this at write time.
function stripAccentsForMatch(s) {
  return (s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "");
}
function normalizeCommanderForMatch(s) {
  return stripAccentsForMatch(s || "").toLowerCase().split(/[,/]/)[0].trim();
}

// Resolves which season a new game belongs to, from playgroup.gg's
// *current* active league -- never trusted from the client (see the
// migration plan's Phase 3 season-resolution design). Auto-creates a
// season the first time a league is seen, using the league's own name as
// the label.
async function resolveSeasonId(env) {
  const activeLeague = await getActiveLeagueId(env);
  const leagueId = String(activeLeague.id);

  let row = await env.DB.prepare("SELECT id FROM seasons WHERE playgroup_league_id = ?").bind(leagueId).first();
  if (row) return row.id;

  // INSERT OR IGNORE + re-SELECT rather than a plain INSERT: two
  // near-simultaneous first-games-of-a-new-league would otherwise race to
  // create two season rows. The unique index on playgroup_league_id makes
  // the loser of that race a no-op instead of an error, and both requests
  // resolve to the same season either way.
  const label = seasonLabelForLeague(activeLeague.name);
  await env.DB.prepare("INSERT OR IGNORE INTO seasons (label, playgroup_league_id) VALUES (?, ?)")
    .bind(label, leagueId).run();
  row = await env.DB.prepare("SELECT id FROM seasons WHERE playgroup_league_id = ?").bind(leagueId).first();
  if (row) return row.id;

  // Still no row for this league_id -- the INSERT OR IGNORE didn't no-op
  // on the playgroup_league_id race it was built for, it silently no-op'd
  // on seasons.label instead: label is ALSO unique (see schema.sql), and
  // playgroup.gg's league name is human-chosen free text, so a different
  // league reusing an old name is possible. Not safe to guess through --
  // fail loud with enough detail to actually fix it.
  const labelClash = await env.DB.prepare("SELECT id, playgroup_league_id FROM seasons WHERE label = ?")
    .bind(label).first();
  if (labelClash) {
    throw new Error(
      `playgroup.gg's active league is named "${activeLeague.name}" (season label "${label}"), which already exists as a season here ` +
      `(id ${labelClash.id}) attached to a different league (${labelClash.playgroup_league_id ?? "none"}). ` +
      `Rename the league on playgroup.gg, or resolve this by hand in D1.`
    );
  }
  throw new Error(`Failed to resolve or create a season for league ${leagueId} ("${activeLeague.name}").`);
}

// "Amass a Gathering Season 4" (or "A mass a gathering season 4") -> "Season 4", matching the existing "Season
// 3" label, so a new season's name reads the same in Discord posts, the
// Closing Ceremony title and the season picker. Falls back to the league's
// full name if stripping would leave nothing.
function seasonLabelForLeague(name) {
  const full = String(name || "").trim();
  return full.replace(/^A\s?mass a Gathering\s+/i, "").trim().replace(/^season\b/i, "Season") || full;
}

// The season every "current season" read scopes to: the one for
// playgroup.gg's active league, created here if it doesn't exist yet. This
// is what makes a new season a clean slate the moment its league starts,
// instead of the app showing the old season's standings until someone logs
// the first game (the old behaviour took MAX(season_id) over games, which
// can't move until a game exists). Falls back to the newest season row if
// playgroup.gg can't be reached, so a read never fails over this.
async function getCurrentSeasonId(env) {
  try {
    return await resolveSeasonId(env);
  } catch (err) {
    console.error("getCurrentSeasonId: couldn't resolve the active league, using the newest season:", err);
    const row = await env.DB.prepare("SELECT MAX(id) AS id FROM seasons").first();
    return row ? row.id : null;
  }
}

// Manually ends the CURRENT season on demand, so the group can have the
// Closing Ceremony whenever THEY decide the season is over, not only when
// playgroup.gg's own active league happens to change. Takes no body and no
// client-supplied season id: "the current season" is resolved the exact
// same way resolveSeasonId resolves it for POST /games, so a stale tab
// holding an old seasonId can never close the wrong one. Idempotent --
// closing an already-closed season is a no-op 200, not an error. No
// permission check beyond the router's blanket requireSession gate, same
// "any signed-in pod member can do anything" philosophy as every other
// write endpoint.
async function handleSeasonClose(request, env, ctx, session) {
  let seasonId;
  try {
    seasonId = await resolveSeasonId(env);
  } catch (err) {
    return jsonResponse({ error: "Failed to resolve current season from playgroup.gg", detail: err.message }, 502);
  }

  const row = await env.DB.prepare(
    "SELECT label, closed_at, (SELECT COUNT(*) FROM games WHERE season_id = seasons.id) AS games FROM seasons WHERE id = ?"
  ).bind(seasonId).first();
  if (row.closed_at) {
    return jsonResponse({ ok: true, seasonId, alreadyClosed: true, closedAt: row.closed_at }, 200);
  }
  // Starting the next league already ended the last season, so a close right
  // after it is someone meaning the old one -- and closing can't be undone.
  if (!row.games) {
    return jsonResponse({ error: `${row.label} has no games yet. The season before it already ended when this league started.` }, 409);
  }

  const closedAt = new Date().toISOString();
  await env.DB.prepare("UPDATE seasons SET closed_at = ?, closed_by_player_id = ? WHERE id = ?")
    .bind(closedAt, session.playerId, seasonId).run();

  // Lock in the season's trophies now, on the request path, so the client's
  // follow-up GET /achievements finds them already minted. That also posts
  // the winners and starts the video (see computeAndMintSeason). On failure
  // the first read of the finished season does all of it instead.
  // (ctx here is the Workers ExecutionContext.)
  try {
    await computeAndMintSeason(env, seasonId, ctx);
  } catch (err) {
    console.error(`Minting season ${seasonId} at close failed; the first read will mint it instead:`, err);
  }

  return jsonResponse({ ok: true, seasonId, alreadyClosed: false, closedAt }, 200);
}

async function handleGamesWrite(request, env, ctx, session) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (!isValidGamePayload(payload)) {
    return jsonResponse({ error: "Payload missing required fields" }, 400);
  }
  // Land denial is only ever a bracket 4 winner's thing (see
  // LAND_DENIAL_WEIGHT) -- checked here too, not just by which cards
  // app.js shows the checkbox on, since this flag changes everyone's rating.
  const landDenial = payload.landDenial === true;
  if (landDenial) {
    const winner = payload.participants.find(p => p.result === "win");
    if (!winner || winner.bracket !== 4) {
      return jsonResponse({ error: "Only a game won by a bracket 4 deck can be marked as won via land denial." }, 400);
    }
  }

  let seasonId;
  try {
    seasonId = await resolveSeasonId(env);
  } catch (err) {
    return jsonResponse({ error: "Failed to resolve current season from playgroup.gg", detail: err.message }, 502);
  }

  // A manually-closed season (see POST /seasons/close) stays matched to
  // playgroup.gg's still-live league until a new league actually starts --
  // resolveSeasonId would otherwise silently reuse and re-open an
  // already-minted, permanently-frozen season.
  const closedSeasonRow = await env.DB.prepare("SELECT closed_at FROM seasons WHERE id = ?").bind(seasonId).first();
  if (closedSeasonRow && closedSeasonRow.closed_at) {
    return jsonResponse({ error: `Season ${seasonId} is closed -- games can't be logged for it until a new playgroup.gg league starts.` }, 409);
  }

  // Resolve every participant's player_id/deck_id up front, before writing
  // anything -- a game should fail whole, not land half-written with a
  // missing or misattributed participant. Deliberately stricter than the
  // client-side default-suggestion matching in app.js (exact normalized
  // match only, no startsWith fallback tier): that logic is just
  // pre-filling a field a human reviews before submitting, this is what
  // actually gets persisted.
  const resolved = [];
  for (const p of payload.participants) {
    const player = await env.DB.prepare("SELECT id FROM players WHERE name = ?").bind(p.player).first();
    if (!player) {
      return jsonResponse({ error: `Unknown player: ${p.player}` }, 400);
    }
    const target = normalizeCommanderForMatch(p.commander);
    const { results: decks } = await env.DB.prepare("SELECT id, name FROM decks WHERE player_id = ?").bind(player.id).all();
    const matches = decks.filter(d => normalizeCommanderForMatch(d.name) === target);
    if (matches.length === 0) {
      return jsonResponse({ error: `No deck found for ${p.player} matching commander "${p.commander}" -- add the deck first via Update the App.` }, 400);
    }
    if (matches.length > 1) {
      return jsonResponse({ error: `Ambiguous deck match for ${p.player} / "${p.commander}" (${matches.length} candidates) -- can't resolve safely.` }, 400);
    }
    resolved.push({ ...p, playerId: player.id, deckId: matches[0].id });
  }

  const nextRow = await env.DB.prepare("SELECT COALESCE(MAX(game_num), 0) + 1 AS next FROM games WHERE season_id = ?")
    .bind(seasonId).first();
  let gameNum = nextRow.next;

  // Two UNIQUE constraints can fail here (playgroup_game_id, and
  // (season_id, game_num)) and they mean different things -- a genuine
  // duplicate submission of the same real game, vs. two DIFFERENT games
  // racing for the same game_num (gameNum was computed from a snapshot
  // a moment ago; another request can insert in between). SQLite's error
  // message names the column(s) involved, so check specifically rather
  // than treating any UNIQUE failure as "already logged" -- that was
  // actively misleading for a numbering race, and silently uncaught
  // (raw 500) for a game with no playgroupGameId at all. The numbering
  // race is retried a few times (recomputing gameNum each time) since
  // it's transient by nature; a genuine duplicate isn't retried.
  let gameId;
  for (let attempt = 1; ; attempt++) {
    try {
      const insertResult = await env.DB.prepare(
        "INSERT INTO games (season_id, game_num, played_at, pod_size, playgroup_game_id, submitted_by_player_id, land_denial) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(seasonId, gameNum, payload.date, payload.podSize, payload.playgroupGameId ?? null, session.playerId, landDenial ? 1 : 0).run();
      gameId = insertResult.meta.last_row_id;
      break;
    } catch (err) {
      const msg = String(err.message);
      if (!msg.includes("UNIQUE")) throw err;

      if (msg.includes("playgroup_game_id")) {
        return jsonResponse({ error: `This game (playgroup_game_id=${payload.playgroupGameId}) has already been logged.` }, 409);
      }
      if (msg.includes("game_num") && attempt < 3) {
        const retryRow = await env.DB.prepare("SELECT COALESCE(MAX(game_num), 0) + 1 AS next FROM games WHERE season_id = ?")
          .bind(seasonId).first();
        gameNum = retryRow.next;
        continue;
      }
      return jsonResponse({ error: "Couldn't assign a game number (too many concurrent submissions) -- please try submitting again." }, 409);
    }
  }

  // The game_results rows are batched together (one atomic transaction),
  // but not atomic with the games insert above -- D1 needs games.id
  // (auto-generated) to build these statements, so it can't be known
  // before that first insert runs. A crash in between would leave an
  // orphan game row with zero results, which is rare, obviously visible
  // (it'd break the aggregates), and recoverable by hand -- an acceptable
  // tradeoff for a small low-traffic app, not a financial system.
  const strengths = resolved.map(p => p.strength);
  const responseResults = [];
  const gameResultStmts = resolved.map((p, i) => {
    const otherStrengths = strengths.filter((_, j) => j !== i);
    const result = p.result === "win" ? 1 : 0;
    const f = computeGameRowFormulas({
      commanderStrength: p.strength,
      otherStrengths,
      result,
      podSize: payload.podSize,
      knockouts: p.knockouts,
      place: p.place,
      tov: p.tov,
      popOff: p.popOff,
      disruptions: p.disruptions,
      recoveries: p.recoveries,
      gamesClearlyBehind: p.gamesClearlyBehind,
      bracket: p.bracket,
    });
    // A bracket change is only ever "unconfirmed" BEFORE it's actually
    // played -- that's what decks.bracket's manual override + bracketPending
    // (computePlayersData) already show as a dashed floor value ahead of
    // time. Once a game is actually logged at the new bracket, it's real
    // data and gets trusted like any other game's result: full f.X,
    // performance fraction included, never floored. (This game's X used to
    // be clamped to the bare bracket number here too, discarding a real
    // win/loss's performance -- see the fix for Manny's Kruphix deck after
    // game 17, where a win still read as flat 3.0.)
    // A land denial game only moves the deck part of the way from its
    // strength going in (p.strength) toward this game's result, kept inside
    // this game's bracket (f.X is always bracket + a 0-1 performance score)
    // so a deck that just moved up a bracket can't land below its floor.
    // Stored already blended, so everything reading a deck's latest
    // strength (computePlayersData and friends) needs no idea this game
    // was special.
    const X = landDenial
      ? Math.min(p.bracket + 1, Math.max(p.bracket, p.strength + LAND_DENIAL_WEIGHT * (f.X - p.strength)))
      : f.X;
    responseResults.push({ player: p.player, commander: p.commander, result: p.result, gameCalculatedDeckStrength: X });
    // Only ever meaningful (and only ever shown as a checkbox in Games to
    // Update) for a deck flagged decks.potential_bracket_4 -- 0/false for
    // every other deck's games, not a real "no" so much as "never asked".
    const earlyTwoCardCombo = p.earlyTwoCardCombo ? 1 : 0;
    return env.DB.prepare(`
      INSERT INTO game_results (
        game_id, player_id, deck_id, commander_strength, result, place, knockouts, tov,
        pop_off, disruptions, recoveries, games_clearly_behind, bracket,
        adjusted_pod_size_score, knockout_score, deck_strength_differential, win_probability,
        player_score, normalized_player_score, normalized_tov, deck_resilience_score,
        game_calculated_deck_strength, early_two_card_combo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      gameId, p.playerId, p.deckId, p.strength, result, p.place, p.knockouts, p.tov,
      p.popOff, p.disruptions, p.recoveries, p.gamesClearlyBehind, p.bracket,
      f.J, f.K, f.L, f.M, f.N, f.O, f.Q, f.U, X, earlyTwoCardCombo
    );
  });

  // A deck stops being "new" the moment it's actually played, regardless
  // of what its new_deck flag was before this -- idempotent (no-op if
  // already 0), so no need to check first.
  const clearNewDeckStmts = resolved.map(p =>
    env.DB.prepare("UPDATE decks SET new_deck = 0 WHERE id = ? AND new_deck = 1").bind(p.deckId)
  );

  await env.DB.batch([...gameResultStmts, ...clearNewDeckStmts]);

  // Fires post-discord-live.yml, which reads the just-written game back
  // out of D1 (via GET /players, /games, /deck-win-rates -- see
  // discord_report.py) and posts the rankings/deck-strength/win-rate
  // screenshots. Fire-and-forget via ctx.waitUntil (same pattern
  // isRateLimited already uses for its own KV-adjacent write below) --
  // the game itself is already durably written above, and app.js's
  // submit-and-wait UX is built on D1 writes landing in ~100-300ms
  // (see the comment above its fetch to this endpoint); awaiting an
  // extra GitHub API round trip here before responding would quietly
  // break that. A dispatch failure (GitHub down, token expired) has
  // nothing left to undo -- it's logged, not surfaced to the client.
  ctx.waitUntil(
    dispatchGithubEvent(env, "post-discord", {}).then(err => {
      if (err) console.error("post-discord dispatch failed:", err);
    })
  );

  // Fire-and-forget, same reasoning as the Discord dispatch above -- a
  // failed/slow playgroup.gg event-log fetch here should never block or
  // fail the actual game submission, since none of game_event_stats feeds
  // the power-spread math (see schema.sql).
  ctx.waitUntil(
    computeAndStoreGameEventStats(env, gameId, payload.playgroupGameId ?? null).catch(err => {
      console.error(`Failed to compute event stats for game ${gameId}:`, err);
    })
  );

  return jsonResponse({ ok: true, gameId, seasonId, gameNum, results: responseResults }, 201);
}

// Fetches one game's full event log from playgroup.gg and sums each
// player's damage_dealt (normal_damage + commander_damage events),
// healing_done, and knockouts (kill events), then stores one row per
// participant in game_event_stats -- see that table's comment in
// schema.sql for why this is computed once and stored rather than
// re-summed on every /achievements read. Matches event.user_id and
// participation.user_id (playgroup.gg's own ids) back to a player_id via
// getUserIdToPlayerIdMap; a participant with no linked playgroup_user_id
// (shouldn't happen for anyone this app tracks, but not asserted) is
// silently skipped rather than failing the whole game's stats.
// ON CONFLICT so this is safe to rerun -- both the backfill pass and a
// resubmitted/corrected game rely on that.
function emptyEventTotals() {
  return {
    damage_dealt: 0, healing_done: 0, knockouts: 0, damage_taken: 0, healing_received: 0, self_rating: null,
    pauses_called: 0, pause_seconds: 0, undos: 0, longest_turn_seconds: 0, shortest_turn_seconds: null,
    turn_count: 0, total_turn_seconds: 0, life_lost: 0, poison_received: 0, cards_milled: 0,
    mulligan_events: 0, kept_hand: false,
  };
}

// Who knocked out whom, from a game's raw events. playgroup.gg sometimes
// logs a kill as self-inflicted -- the eliminated player as both user_id
// and receiver_user_id -- with no record of who landed the blow (seen in
// Season 4 game 7: Shuurit dealt Ecthelion the final damage, and Thoros
// dealt Shuurit his, but both kills were logged against the victim). A
// self-logged kill goes to whoever last damaged that player before it; if
// nobody did, no one is credited. Kept in step with
// deriveGameFieldsFromRawGame in app.js, which applies the same rule to
// the Games to Update KOs prefill.
const DAMAGE_EVENT_KINDS = new Set(["normal_damage", "commander_damage", "poison_tokens"]);
function resolveKnockouts(events) {
  const sorted = [...(events || [])].sort((a, b) => new Date(a.happened_at) - new Date(b.happened_at));
  const lastDamagerOf = {}; // receiver_user_id -> user_id of the latest opponent to damage them
  const knockouts = [];
  for (const e of sorted) {
    if (DAMAGE_EVENT_KINDS.has(e.kind) && e.user_id != null && e.receiver_user_id != null && e.user_id !== e.receiver_user_id) {
      lastDamagerOf[e.receiver_user_id] = e.user_id;
    } else if (e.kind === "kill" && e.receiver_user_id != null) {
      const killerUserId = e.user_id != null && e.user_id !== e.receiver_user_id ? e.user_id : lastDamagerOf[e.receiver_user_id];
      if (killerUserId != null) knockouts.push({ killerUserId, receiverUserId: e.receiver_user_id });
    }
  }
  return knockouts;
}

// eloCache (optional) is shared across calls in one backfill run: a deck's
// league elo_history covers every game it played that league, so it only
// needs fetching once per run, not once per game.
async function computeAndStoreGameEventStats(env, gameId, playgroupGameId, eloCache = new Map()) {
  if (!playgroupGameId) return;

  const res = await pgFetch(`/playgroups/${PLAYGROUP_ID}/games/${playgroupGameId}?include_events=true`, env);
  if (!res.ok) {
    console.error(`event-stats fetch failed for game ${playgroupGameId}: HTTP ${res.status}`);
    return;
  }
  const raw = await res.json();
  const userIdToPlayerId = await getUserIdToPlayerIdMap(env);

  const totals = {}; // playerId -> emptyEventTotals()
  const get = playerId => (totals[playerId] || (totals[playerId] = emptyEventTotals()));

  // playgroup.gg logs multiple "kill" events for a single real elimination
  // (confirmed against a real game: one player's 3 real KOs in a 4-player
  // pod showed up as 12 raw kill events, ~4 per receiver_user_id) -- a
  // plain per-event count over-counts, sometimes past what's even possible
  // in the pod. Dedupe per killer by distinct receiver_user_id instead;
  // finalized below once every event's been seen, not incremented inline
  // like the other totals, since "distinct" can only be known after the
  // fact.
  const knockoutReceiversByPlayer = {}; // playerId -> Set(receiver_user_id)

  let startingPlayerId = null;
  for (const e of raw.events || []) {
    const playerId = userIdToPlayerId[e.user_id];
    const receiverPlayerId = userIdToPlayerId[e.receiver_user_id];
    if (e.kind === "normal_damage" || e.kind === "commander_damage") {
      if (playerId) get(playerId).damage_dealt += e.amount || 0;
      if (receiverPlayerId) get(receiverPlayerId).damage_taken += e.amount || 0;
    } else if (e.kind === "healing") {
      if (playerId) get(playerId).healing_done += e.amount || 0;
      if (receiverPlayerId) get(receiverPlayerId).healing_received += e.amount || 0;
    } else if (e.kind === "self_rating") {
      if (playerId) get(playerId).self_rating = e.amount ?? null;
    } else if (e.kind === "starting_player") {
      // First starting_player event wins -- confirmed against a real game
      // that an undo can re-fire this kind, so "first" (not "last") is the
      // one that actually reflects who started, same reasoning
      // deriveGameFieldsFromRawGame in app.js already applies to kill
      // events via happened_at ordering.
      if (startingPlayerId === null && playerId) startingPlayerId = playerId;
    } else if (e.kind === "undo") {
      if (playerId) get(playerId).undos += 1;
    } else if (e.kind === "pause_start") {
      if (playerId) get(playerId).pauses_called += 1;
    } else if (e.kind === "life_loss" || e.kind === "poison_tokens" || e.kind === "mill") {
      // Credited to whoever lost the life / took the poison / got milled.
      // Not yet seen in a real Amass game, so which side playgroup.gg puts
      // the affected player on isn't confirmed -- receiver first, then the
      // event's own user_id for a self-inflicted event with no receiver.
      const affected = e.receiver_user_id != null ? receiverPlayerId : playerId;
      if (affected) {
        const field = e.kind === "life_loss" ? "life_lost" : e.kind === "poison_tokens" ? "poison_received" : "cards_milled";
        get(affected)[field] += e.amount || 0;
      }
    } else if (e.kind === "mulligan") {
      if (playerId) get(playerId).mulligan_events += 1;
    } else if (e.kind === "keep_hand") {
      if (playerId) get(playerId).kept_hand = true;
    }
  }
  for (const { killerUserId, receiverUserId } of resolveKnockouts(raw.events)) {
    const playerId = userIdToPlayerId[killerUserId];
    if (!playerId) continue;
    if (!knockoutReceiversByPlayer[playerId]) knockoutReceiversByPlayer[playerId] = new Set();
    knockoutReceiversByPlayer[playerId].add(receiverUserId);
  }
  for (const [playerId, receivers] of Object.entries(knockoutReceiversByPlayer)) {
    get(playerId).knockouts = receivers.size;
  }

  // Pause duration needs strict chronological pairing (a pause_start's
  // matching pause_stop, whoever ends up resuming -- confirmed against a
  // real game that it's usually but not always the same user_id), so this
  // is its own pass over events sorted by happened_at rather than folded
  // into the single pass above. Attributed to whoever CALLED the pause,
  // not whoever ended it. An unmatched trailing pause_start (game data
  // exported mid-pause) contributes nothing rather than guessing an end.
  //
  // Turn duration rides the same sorted pass: each pass_turn marks the end
  // of the turn that started at the previous pass_turn (or start_game, for
  // the very first turn) -- attributed to whoever's pass_turn it is, since
  // that's whose turn just elapsed. Raw wall-clock time, not adjusted for
  // pauses -- confirmed against a real ~7-hour game that a long turn is
  // usually the whole table slowing down together late in a marathon
  // session, not one player stalling, so this is a fun/quirky stat like
  // Bio Break Champion, not a rigorous one. No start_game event at all
  // (shouldn't happen, not asserted) means no turn timing for this game
  // rather than guessing an anchor.
  const sortedEvents = [...(raw.events || [])].sort((a, b) => new Date(a.happened_at) - new Date(b.happened_at));
  let openPause = null;
  const startGameEvent = sortedEvents.find(e => e.kind === "start_game");
  let turnStartedAt = startGameEvent ? new Date(startGameEvent.happened_at) : null;
  for (const e of sortedEvents) {
    if (e.kind === "pause_start") {
      const playerId = userIdToPlayerId[e.user_id];
      openPause = { startedAt: new Date(e.happened_at), playerId };
    } else if (e.kind === "pause_stop" && openPause) {
      const seconds = Math.max(0, Math.round((new Date(e.happened_at) - openPause.startedAt) / 1000));
      if (openPause.playerId) get(openPause.playerId).pause_seconds += seconds;
      openPause = null;
    } else if (e.kind === "pass_turn" && turnStartedAt) {
      const happenedAt = new Date(e.happened_at);
      const seconds = Math.max(0, Math.round((happenedAt - turnStartedAt) / 1000));
      const playerId = userIdToPlayerId[e.user_id];
      if (playerId) {
        const t = get(playerId);
        if (seconds > t.longest_turn_seconds) t.longest_turn_seconds = seconds;
        if (t.shortest_turn_seconds === null || seconds < t.shortest_turn_seconds) t.shortest_turn_seconds = seconds;
        t.turn_count += 1;
        t.total_turn_seconds += seconds;
      }
      turnStartedAt = happenedAt;
    }
  }

  const stmts = [];
  for (const p of raw.participations || []) {
    const playerId = userIdToPlayerId[p.user_id];
    if (!playerId) continue;
    const t = get(playerId);
    const endingLife = typeof raw.life_amount === "number"
      ? raw.life_amount - t.damage_taken - t.life_lost + t.healing_received
      : null;
    // participations' mulligans_taken is often null even when the event
    // log has the whole opening-hand sequence. A keep_hand event means that
    // sequence was recorded, so the mulligan events before it are a real
    // count (0 included); no keep_hand means no way to tell, so null.
    const mulligans = p.mulligans_taken ?? (t.kept_hand ? t.mulligan_events : null);
    stmts.push(env.DB.prepare(`
      INSERT INTO game_event_stats (
        game_id, player_id, damage_dealt, healing_done, knockouts,
        fun_rating, salt_rating, mulligans_taken, self_rating,
        damage_taken, healing_received, ending_life,
        pauses_called, pause_seconds, undos, longest_turn_seconds, shortest_turn_seconds,
        turn_count, total_turn_seconds, life_lost, poison_received, cards_milled
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (game_id, player_id) DO UPDATE SET
        damage_dealt = excluded.damage_dealt, healing_done = excluded.healing_done, knockouts = excluded.knockouts,
        fun_rating = excluded.fun_rating, salt_rating = excluded.salt_rating, mulligans_taken = excluded.mulligans_taken,
        self_rating = excluded.self_rating, damage_taken = excluded.damage_taken,
        healing_received = excluded.healing_received, ending_life = excluded.ending_life,
        pauses_called = excluded.pauses_called, pause_seconds = excluded.pause_seconds, undos = excluded.undos,
        longest_turn_seconds = excluded.longest_turn_seconds, shortest_turn_seconds = excluded.shortest_turn_seconds,
        turn_count = excluded.turn_count, total_turn_seconds = excluded.total_turn_seconds,
        life_lost = excluded.life_lost, poison_received = excluded.poison_received, cards_milled = excluded.cards_milled
    `).bind(
      gameId, playerId, t.damage_dealt, t.healing_done, t.knockouts,
      p.fun_rating ?? null, p.salt_rating ?? null, mulligans, t.self_rating,
      t.damage_taken, t.healing_received, endingLife,
      t.pauses_called, t.pause_seconds, t.undos, t.longest_turn_seconds, t.shortest_turn_seconds,
      t.turn_count, t.total_turn_seconds, t.life_lost, t.poison_received, t.cards_milled
    ));
  }

  // League Elo per participant, scoped to the league of the season this
  // game is logged under -- never global, never the currently active
  // league (a backfilled Season 3 game must not get Season 4 ratings).
  // A season with no playgroup_league_id (spreadsheet-migrated) gets none.
  const seasonRow = await env.DB.prepare(
    "SELECT s.playgroup_league_id FROM games g JOIN seasons s ON s.id = g.season_id WHERE g.id = ?"
  ).bind(gameId).first();
  const leagueId = seasonRow && seasonRow.playgroup_league_id;
  if (leagueId) {
    await Promise.all((raw.participations || []).map(async p => {
      const playerId = userIdToPlayerId[p.user_id];
      if (!playerId || !p.deck_id) return;
      const history = await getLeagueEloHistory(env, p.deck_id, leagueId, eloCache);
      const entry = history && history.find(h => h.game_id === Number(playgroupGameId));
      if (!entry) return;
      stmts.push(env.DB.prepare("UPDATE game_results SET elo_rating = ?, elo_delta = ? WHERE game_id = ? AND player_id = ?")
        .bind(entry.rating ?? null, entry.delta ?? null, gameId, playerId));
    }));
  }

  // Raw wall-clock length, pauses included. Same Date parsing of
  // playgroup.gg's "YYYY-MM-DD HH:MM:SS +ZZZZ" timestamps the pass above
  // already relies on for happened_at.
  const startedMs = new Date(raw.started_at).getTime();
  const endedMs = new Date(raw.ended_at).getTime();
  const durationSeconds = Number.isFinite(startedMs) && Number.isFinite(endedMs) && endedMs >= startedMs
    ? Math.round((endedMs - startedMs) / 1000)
    : null;

  // Game-level facts (not per-player) -- one UPDATE alongside the
  // per-participant INSERTs above, same batch/transaction.
  stmts.push(env.DB.prepare("UPDATE games SET win_con = ?, starting_player_id = ?, duration_seconds = ?, total_rounds = ? WHERE id = ?")
    .bind(raw.win_con ?? null, startingPlayerId, durationSeconds, raw.total_rounds ?? null, gameId));

  if (stmts.length > 0) await env.DB.batch(stmts);
}

// One deck's Elo history within one league, fetched at most once per
// eloCache. null on any failure -- Elo is a nice-to-have, never a reason
// to fail the rest of a game's stats.
async function getLeagueEloHistory(env, pgDeckId, leagueId, eloCache) {
  const key = `${pgDeckId}:${leagueId}`;
  if (!eloCache.has(key)) {
    eloCache.set(key, (async () => {
      const res = await pgFetch(
        `/decks/${pgDeckId}/elo_history?playgroup_id=${PLAYGROUP_ID}&league_id=${leagueId}&include_archived=true`,
        env
      );
      if (!res.ok) return null;
      const data = await res.json();
      return data.history || [];
    })().catch(() => null));
  }
  return eloCache.get(key);
}

// New players + new decks for existing players, in one combined write --
// mirrors the existing single-submit-button UX in app.js's Update the App
// tab (renderRosterUpdateSubmit posts both newPlayers and
// newDecksForExisting together), unlike the plan doc's original "POST
// /players, POST /decks" split, which would have made the client
// orchestrate two calls and reconcile a partial failure between them.
//
// No KV dedupe guard, unlike the old GitHub-dispatch roster endpoint this
// replaced had -- that existed specifically because the GitHub Action
// round trip took 1-3 minutes, long enough for a second click to beat a
// disabled-button guard. A D1 write lands in ~100-300ms, far too narrow a
// window for that same concern to carry the same weight. A duplicate
// player name is still caught (see below); a duplicate deck name for
// the same player is not --
// decks have no uniqueness constraint yet, since nothing currently
// submits at high enough frequency or low enough supervision for that gap
// to matter in practice. Worth a real constraint if that ever changes.
async function handleRosterWrite(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (!isValidRosterUpdatePayload(payload)) {
    return jsonResponse({ error: "Payload missing required fields" }, 400);
  }

  const createdPlayers = [];
  const createdDecks = [];

  for (const p of payload.newPlayers) {
    const existing = await env.DB.prepare("SELECT id FROM players WHERE name = ?").bind(p.displayName).first();
    if (existing) {
      return jsonResponse({ error: `A player named "${p.displayName}" already exists.` }, 409);
    }
    const insertPlayer = await env.DB.prepare("INSERT INTO players (name, playgroup_username, playgroup_user_id) VALUES (?, ?, ?)")
      .bind(p.displayName, p.username, p.userId ?? null).run();
    const playerId = insertPlayer.meta.last_row_id;
    createdPlayers.push({ id: playerId, name: p.displayName, username: p.username });

    if (p.decks.length) {
      const deckStmts = p.decks.map(d =>
        env.DB.prepare("INSERT INTO decks (player_id, name, baseline_power, playgroup_deck_id, playgroup_deck_name, new_deck, potential_bracket_4, color_identity) VALUES (?, ?, ?, ?, ?, 1, ?, ?)")
          .bind(playerId, d.name, d.power, d.playgroupDeckId != null ? String(d.playgroupDeckId) : null, d.playgroupDeckName ?? null, d.potentialBracket4 ? 1 : 0, d.colorIdentity ?? null)
      );
      await env.DB.batch(deckStmts);
    }
    createdDecks.push(...p.decks.map(d => ({ player: p.displayName, name: d.name })));
  }

  for (const d of payload.newDecksForExisting) {
    const player = await env.DB.prepare("SELECT id FROM players WHERE name = ?").bind(d.player).first();
    if (!player) {
      return jsonResponse({ error: `Unknown player: ${d.player}` }, 400);
    }
    // declaredBracket: a bracket picked over the one playgroup.gg has, kept
    // as the app's own so the next sync doesn't undo the pick.
    await env.DB.prepare("INSERT INTO decks (player_id, name, baseline_power, playgroup_deck_id, playgroup_deck_name, new_deck, potential_bracket_4, color_identity, bracket) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)")
      .bind(player.id, d.name, d.power, d.playgroupDeckId != null ? String(d.playgroupDeckId) : null, d.playgroupDeckName ?? null, d.potentialBracket4 ? 1 : 0, d.colorIdentity ?? null, d.declaredBracket ?? null).run();
    createdDecks.push({ player: d.player, name: d.name });
  }

  return jsonResponse({ ok: true, createdPlayers, createdDecks }, 201);
}

// Manually declares a deck's new bracket ahead of any game being logged
// there -- for a player who's upgraded a deck and wants Set Up Pod's power
// spread validation to reflect the new bracket's floor immediately, rather
// than waiting for the next real game to be logged (see computePlayersData
// for how this is applied). bracket: null clears a previously-set
// declaration. Deliberately only touches decks.bracket -- never writes
// game_results or baseline_power -- so it can't retroactively change any
// already-logged game's numbers.
async function handleDeckBracketWrite(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (!isValidBracketPayload(payload)) {
    return jsonResponse({ error: "Payload must include deckId (number) and bracket (integer 1-5, or null to clear)" }, 400);
  }
  const deck = await env.DB.prepare("SELECT id FROM decks WHERE id = ?").bind(payload.deckId).first();
  if (!deck) {
    return jsonResponse({ error: `Unknown deck: ${payload.deckId}` }, 400);
  }
  await env.DB.prepare("UPDATE decks SET bracket = ? WHERE id = ?").bind(payload.bracket, payload.deckId).run();
  return jsonResponse({ ok: true, deckId: payload.deckId, bracket: payload.bracket });
}

// Curates which decks are even eligible for the early-two-card-combo
// checkbox in Games to Update (see isValidGamePayload/handleGamesWrite) --
// most decks never would be. Purely a manual flag, never touched by any
// other write path.
async function handleDeckPotentialBracket4Write(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (!isValidPotentialBracket4Payload(payload)) {
    return jsonResponse({ error: "Payload must include deckId (number) and potentialBracket4 (boolean)" }, 400);
  }
  const deck = await env.DB.prepare("SELECT id FROM decks WHERE id = ?").bind(payload.deckId).first();
  if (!deck) {
    return jsonResponse({ error: `Unknown deck: ${payload.deckId}` }, 400);
  }
  await env.DB.prepare("UPDATE decks SET potential_bracket_4 = ? WHERE id = ?")
    .bind(payload.potentialBracket4 ? 1 : 0, payload.deckId).run();
  return jsonResponse({ ok: true, deckId: payload.deckId, potentialBracket4: payload.potentialBracket4 });
}

// ---------- GET /playgroup-games : live playgroup.gg read ----------

async function getActiveLeagueId(env) {
  const cached = await kvGetJson(env, ACTIVE_LEAGUE_CACHE_KEY, null);
  if (cached) return cached;

  const meRes = await pgFetch("/me", env);
  if (!meRes.ok) throw new Error(`/me failed: HTTP ${meRes.status}`);
  const me = await meRes.json();

  const pgListRes = await pgFetch(`/users/${me.id}/playgroups`, env);
  if (!pgListRes.ok) throw new Error(`/users/${me.id}/playgroups failed: HTTP ${pgListRes.status}`);
  const playgroups = await pgListRes.json();

  const playgroup = playgroups.find(p => p.id === PLAYGROUP_ID);
  if (!playgroup) throw new Error(`Playgroup ${PLAYGROUP_ID} not found for this account`);
  const active = (playgroup.leagues || []).find(l => l.active);
  if (!active) throw new Error(`No active league found for playgroup ${PLAYGROUP_ID}`);

  await env.DECK_CACHE.put(ACTIVE_LEAGUE_CACHE_KEY, JSON.stringify(active), { expirationTtl: ACTIVE_LEAGUE_CACHE_TTL_SECONDS });
  return active;
}

// Fetches league-scoped ELO history for each deck ID in parallel and
// returns the set of confirmed active-league game IDs (the only ground
// truth playgroup.gg offers -- there's no league field on a game itself).
async function confirmGameIdsForDecks(deckIds, activeLeague, env) {
  const ids = new Set();
  await Promise.all(deckIds.map(async deckId => {
    const res = await pgFetch(
      `/decks/${deckId}/elo_history?playgroup_id=${PLAYGROUP_ID}&league_id=${activeLeague.id}`,
      env
    );
    if (!res.ok) return;
    const data = await res.json();
    for (const h of data.history || []) ids.add(h.game_id);
  }));
  return ids;
}

function deckIdsInGame(game) {
  const ids = new Set();
  for (const p of game.participations) {
    if (p.deck_id) ids.add(p.deck_id);
  }
  return ids;
}

// Which playgroup.gg accounts map to which tracked player -- read live
// from D1 instead of a hardcoded constant, so a player written via
// POST /roster is picked up immediately, no redeploy needed. Uncached and
// cheap, same reasoning as computePlayersData/handleRosterDiff already
// querying D1 fresh on every request. Participants whose user id isn't
// in this map (guests, other accounts) get dropped from the output, same
// as the old hardcoded map used to do.
//
// Keyed by playgroup_user_id (a stable numeric id), not
// playgroup_username -- confirmed the hard way that a username is NOT
// stable: a real player renamed their playgroup.gg account mid-session,
// which silently broke every username-keyed lookup (they stopped
// showing as tracked, and their decks disappeared from matching)
// without erroring anywhere. user_id is available both on roster-diff's
// member objects and on raw game participations, so this same map now
// covers both call sites below.
async function getUserIdToPlayerMap(env) {
  const { results } = await env.DB.prepare(
    "SELECT name, playgroup_user_id FROM players WHERE playgroup_user_id IS NOT NULL"
  ).all();
  const map = {};
  for (const row of results) map[row.playgroup_user_id] = row.name;
  return map;
}

// Same shape as getUserIdToPlayerMap above, but the D1 player id rather
// than the display name -- what computeAndStoreGameEventStats needs to
// write game_event_stats rows (player_id, not player name).
async function getUserIdToPlayerIdMap(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, playgroup_user_id FROM players WHERE playgroup_user_id IS NOT NULL"
  ).all();
  const map = {};
  for (const row of results) map[row.playgroup_user_id] = row.id;
  return map;
}

async function computePlaygroupGames(env, forceRecheckGameId) {
  if (!env.DECK_CACHE) {
    throw new Error("DECK_CACHE KV namespace is not bound to this Worker (Settings -> Bindings)");
  }

  const userIdToPlayer = await getUserIdToPlayerMap(env);
  const activeLeague = await getActiveLeagueId(env);

  const gamesRes = await pgFetch(`/playgroups/${PLAYGROUP_ID}/games?limit=100`, env);
  if (!gamesRes.ok) throw new Error(`games list failed: HTTP ${gamesRes.status}`);
  const allGames = await gamesRes.json();

  // ---- Per-game league classification ----
  // A game played weeks ago essentially never has its league membership
  // changed again, so classifying it once and trusting that forever is
  // safe and keeps this cheap. But it's NOT actually permanent: a human
  // can reassign or remove a game's league on playgroup.gg after the
  // fact (confirmed both directions -- a brand-new game's deck ELO
  // history can lag behind the game record being complete, reading as
  // "not in this league" before playgroup.gg finishes processing it; and
  // someone can deliberately un-league a game later). RECLASSIFY_WINDOW_MS
  // keeps recent games' classification on a short leash -- re-verified at
  // most once per RECLASSIFY_MIN_INTERVAL_MS -- so a correction on
  // playgroup.gg's end shows up here within one refresh cycle instead of
  // needing a manual ?recheck=<id>. Games older than the window are
  // treated as settled and never re-checked again, which is what keeps
  // this affordable.
  const classifiedKey = `classified_games:${activeLeague.id}`;
  const rawClassified = await kvGetJson(env, classifiedKey, {});
  const classified = {};
  for (const [id, raw] of Object.entries(rawClassified)) {
    // Old cache entries were a plain boolean with no timestamp -- treat as
    // "never checked under this scheme" so a still-recent one gets one
    // fresh verification pass instead of being trusted blindly forever.
    classified[id] = typeof raw === "boolean" ? { active: raw, checkedAt: 0 } : raw;
  }
  if (forceRecheckGameId != null && forceRecheckGameId in classified) {
    delete classified[forceRecheckGameId];
  }

  const now = Date.now();
  const needsClassification = g => {
    const entry = classified[g.id];
    if (!entry) return true;
    const gameAgeMs = now - new Date(g.started_at).getTime();
    if (gameAgeMs > RECLASSIFY_WINDOW_MS) return false; // old enough to trust permanently
    return (now - entry.checkedAt) > RECLASSIFY_MIN_INTERVAL_MS;
  };
  const unclassifiedGames = allGames.filter(needsClassification);

  const uncoveredDeckIds = new Set();
  for (const g of unclassifiedGames) {
    for (const id of deckIdsInGame(g)) uncoveredDeckIds.add(id);
  }
  const deckIdsToCheck = [...uncoveredDeckIds].slice(0, MAX_DECK_CHECKS_PER_RUN);
  const checkedDeckIdSet = new Set(deckIdsToCheck);

  let decksCheckedCount = 0;
  if (deckIdsToCheck.length > 0) {
    decksCheckedCount = deckIdsToCheck.length;
    const confirmedIds = await confirmGameIdsForDecks(deckIdsToCheck, activeLeague, env);

    let changed = false;
    for (const g of unclassifiedGames) {
      const gameDeckIds = deckIdsInGame(g);
      const allDecksChecked = [...gameDeckIds].every(id => checkedDeckIdSet.has(id));
      if (!allDecksChecked) continue; // retry this game next run once its remaining decks are checked
      classified[g.id] = { active: confirmedIds.has(g.id), checkedAt: now };
      changed = true;
    }
    if (changed) {
      await env.DECK_CACHE.put(classifiedKey, JSON.stringify(classified));
    }
  }

  const activeGames = allGames.filter(g => classified[g.id] && classified[g.id].active === true);

  // ---- Commander names, cached with a soft expiry ----
  // Not present on the games/participations payload, only on the deck
  // itself. Cached (unlike league membership) because a deck's commander
  // can legitimately change over time.
  const commanderCache = await kvGetJson(env, "commander_names", {});
  const activeDeckIds = new Set();
  for (const g of activeGames) {
    for (const id of deckIdsInGame(g)) activeDeckIds.add(id);
  }
  const staleOrMissing = [...activeDeckIds].filter(id => {
    const entry = commanderCache[id];
    return !entry || (now - entry.cachedAt) > COMMANDER_NAME_MAX_AGE_MS;
  });
  const deckIdsToLookUp = staleOrMissing.slice(0, MAX_COMMANDER_LOOKUPS_PER_RUN);

  if (deckIdsToLookUp.length > 0) {
    await Promise.all(deckIdsToLookUp.map(async deckId => {
      const res = await pgFetch(`/decks/${deckId}`, env);
      if (!res.ok) return;
      const deck = await res.json();
      commanderCache[deckId] = {
        name: deck.commander ? deck.commander.name : deck.name,
        cachedAt: now,
      };
    }));
    await env.DECK_CACHE.put("commander_names", JSON.stringify(commanderCache));
  }

  const games = [];
  for (const g of activeGames.sort((a, b) => a.started_at.localeCompare(b.started_at))) {
    const participants = [];
    let untracked = 0;
    for (const p of g.participations) {
      const player = p.user_id ? userIdToPlayer[p.user_id] : null;
      if (!player) { untracked++; continue; }
      const cachedCommander = commanderCache[p.deck_id];
      participants.push({
        player,
        commander: (cachedCommander && cachedCommander.name) || p.deck_name,
        deck_name: p.deck_name,
        result: p.winner ? "win" : "loss",
      });
    }
    if (participants.length < 2) continue;
    const entry = {
      playgroup_game_id: g.id,
      date: g.started_at.slice(0, 10),
      pod_size: participants.length,
      participants,
    };
    if (untracked) {
      entry.note = `${untracked} additional participant(s) in this game are not tracked spreadsheet players and are excluded from pod_size and all participants below.`;
    }
    games.push(entry);
  }

  return {
    generated_at: new Date().toISOString(),
    league: activeLeague.name,
    note: "pod_size counts only tracked spreadsheet players (matches how the Game Log formulas treat pod size -- every slot needs a Commander Strength value). See per-game \"note\" if untracked participants were excluded.",
    // D1's players.playgroup_user_id is the one place a new playgroup.gg
    // member gets added (via POST /roster) -- everything downstream
    // (app.js's Pod Validator player list, this games list, commander
    // lookups) picks it up from here rather than keeping a second
    // hardcoded copy of "who's tracked."
    known_players: [...new Set(Object.values(userIdToPlayer))],
    games,
    debug: {
      all_time_games: allGames.length,
      games_already_classified: allGames.length - unclassifiedGames.length,
      games_needing_classification: unclassifiedGames.length,
      unique_decks_needing_check: uncoveredDeckIds.size,
      decks_checked_this_run: decksCheckedCount,
      decks_left_for_next_run: Math.max(0, uncoveredDeckIds.size - deckIdsToCheck.length),
      active_games: activeGames.length,
      active_unique_decks: activeDeckIds.size,
      commander_lookups_made: deckIdsToLookUp.length,
      commander_lookups_left: Math.max(0, staleOrMissing.length - deckIdsToLookUp.length),
      approx_subrequests: 3 + deckIdsToCheck.length + deckIdsToLookUp.length,
    },
  };
}

async function handlePlaygroupGames(env, ctx, request) {
  const forceRecheckGameId = new URL(request.url).searchParams.get("recheck");

  let data;
  try {
    data = await computePlaygroupGames(env, forceRecheckGameId);
  } catch (err) {
    return jsonResponse({ error: "Failed to read playgroup.gg", detail: err.message }, 502);
  }

  return jsonResponse(data, 200, { "Cache-Control": "no-store" });
}

// ---------- GET /debug/game : raw single-game passthrough ----------

// Straight pass-through of playgroup.gg's own GET
// /playgroups/{playgroup_id}/games/{game_id} -- none of /playgroup-games'
// filtering (tracked players only, reshaped fields) or league
// classification logic in the way. Not used by the app itself; purely a
// manual debugging aid for inspecting exactly what playgroup.gg returns
// for one specific game.
async function handleDebugGame(request, env) {
  const url = new URL(request.url);
  const gameId = url.searchParams.get("id");
  if (!gameId || !/^\d+$/.test(gameId)) {
    return jsonResponse({ error: "?id=<numeric game id> is required" }, 400);
  }
  const includeEvents = url.searchParams.get("events") === "true";

  const res = await pgFetch(
    `/playgroups/${PLAYGROUP_ID}/games/${gameId}${includeEvents ? "?include_events=true" : ""}`,
    env
  );
  const body = await res.text();
  return new Response(body, {
    status: res.status,
    headers: { ...corsHeaders(), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Same reasoning as handleDebugGame above -- raw pass-through of one
// playgroup.gg user's deck list exactly as their API returns it, no
// filtering/reshaping. handleRosterDiff (below) calls this same
// playgroup.gg endpoint but whitelists specific fields onto its own
// response shape, so a new field playgroup.gg adds would be silently
// dropped there -- this route exists specifically so a new field is
// visible before deciding whether/how to surface it. Not used by the app.
async function handleDebugDecks(request, env) {
  const url = new URL(request.url);
  const userId = url.searchParams.get("user_id");
  if (!userId || !/^\d+$/.test(userId)) {
    return jsonResponse({ error: "?user_id=<numeric playgroup.gg user id> is required" }, 400);
  }

  const res = await pgFetch(`/users/${userId}/decks?include_archived=true`, env);
  const body = await res.text();
  return new Response(body, {
    status: res.status,
    headers: { ...corsHeaders(), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Same reasoning again -- raw pass-through of the playgroup's games list,
// unfiltered by /playgroup-games' own active-league classification (which
// a brand new game might not have been assigned yet) or handlePlaygroupGames'
// tracked-players-only reshaping. Sorted newest first so the most
// recently played game is always results[0], not used by the app.
async function handleDebugGamesList(request, env) {
  const url = new URL(request.url);
  const limit = url.searchParams.get("limit") || "10";

  const res = await pgFetch(`/playgroups/${PLAYGROUP_ID}/games?limit=${encodeURIComponent(limit)}`, env);
  const body = await res.text();
  let sorted = body;
  try {
    const games = JSON.parse(body);
    if (Array.isArray(games)) {
      sorted = JSON.stringify(games.sort((a, b) => b.started_at.localeCompare(a.started_at)));
    }
  } catch {
    // Fall through and return whatever playgroup.gg sent, unsorted --
    // an error here shouldn't hide the raw response from view.
  }
  return new Response(sorted, {
    status: res.status,
    headers: { ...corsHeaders(), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Raw pass-through of every league on this playgroup and its own `active`
// flag -- unlike getActiveLeagueId (which only ever surfaces the first
// .find(active) match, the one resolveSeasonId/the achievements reveal
// check actually act on), this shows ALL of them. Confirmed the hard way
// that playgroup.gg allows more than one league active at once: reactivating
// an old season's league here does NOT deactivate the current one, and
// nothing in this app disambiguates between two simultaneously-active
// leagues -- it just silently keeps using whichever one is first in the
// array. Check this before reactivating an old league, not after.
async function handleDebugLeagues(env) {
  const meRes = await pgFetch("/me", env);
  const me = await meRes.json();
  const pgListRes = await pgFetch(`/users/${me.id}/playgroups`, env);
  const playgroups = await pgListRes.json();
  const playgroup = playgroups.find(p => p.id === PLAYGROUP_ID);
  return jsonResponse(
    { leagues: (playgroup && playgroup.leagues) || [] },
    200,
    { "Cache-Control": "no-store" }
  );
}

// Authoritative game-id membership for an arbitrary league, reusing
// confirmGameIdsForDecks (normally only ever called against whatever
// getActiveLeagueId resolves to) against a caller-supplied league_id +
// deck_ids list instead. Built to reconcile Season 2's real playgroup.gg
// membership (confirmed: exactly 24 games, matching the count playgroup.gg's
// own UI shows for that league) against a spreadsheet/date-range guess --
// kept around for the next time an old league needs the same treatment.
async function handleDebugLeagueGameIds(request, env) {
  const url = new URL(request.url);
  const leagueId = url.searchParams.get("league_id");
  const deckIdsParam = url.searchParams.get("deck_ids");
  if (!leagueId || !deckIdsParam) {
    return jsonResponse({ error: "?league_id=<id>&deck_ids=<comma-separated> required" }, 400);
  }
  const deckIds = deckIdsParam.split(",").map(s => Number(s.trim())).filter(Boolean);
  const ids = await confirmGameIdsForDecks(deckIds, { id: leagueId }, env);
  return jsonResponse({ leagueId, deckIdsChecked: deckIds.length, gameIds: [...ids].sort((a, b) => a - b), count: ids.size }, 200, { "Cache-Control": "no-store" });
}

// ---------- GET /roster-diff : who/what is on playgroup.gg but not yet tracked ----------

// playgroup.gg's Deck.color_identity is an unordered array (e.g. ["G","U"]) --
// collapsed to a plain string in a fixed WUBRG order (e.g. "UG") so it's
// directly usable as a stable sequence of wedges for the identity coin
// (buildIdentityCoin in app.js) without either side re-sorting. Empty array
// -> "" (a confirmed colorless deck), which decks.color_identity treats as
// meaningfully different from NULL ("never captured") -- see schema.sql.
const WUBRG_ORDER = ["W", "U", "B", "R", "G"];
function toCanonicalColorString(colors) {
  if (!Array.isArray(colors)) return null;
  return WUBRG_ORDER.filter(c => colors.includes(c)).join("");
}

// computeRosterDiff already fetches every tracked player's full deck list
// (including archived status and color identity) fresh from playgroup.gg on
// every call -- the cheapest possible way to keep decks.archived/
// decks.color_identity from drifting stale is to piggyback on that instead
// of a separate sync job. Fire-and-forget via ctx.waitUntil (same pattern as
// handleGamesWrite's post-discord dispatch): this is a GET endpoint, so a
// slow or failed write here should never affect the response app.js is
// waiting on. Only writes rows that actually changed, not a blind rewrite of
// every tracked deck on every request. Also carries the deck-identity
// columns in SYNCED_DECK_DETAIL_FIELDS (commander art, partner, decklist
// link, playgroup.gg bracket).
// The deck-identity columns synced straight across, as {D1 column:
// computeRosterDiff field}. Unlike color_identity, a null here is a real
// value (a partner removed, a decklist link cleared) and is written as one.
const SYNCED_DECK_DETAIL_FIELDS = {
  commander_scryfall_id: "commander_scryfall_id",
  commander_art_url: "commander_art_url",
  partner_name: "partner_name",
  partner_art_url: "partner_art_url",
  decklist_url: "decklist_url",
  playgroup_bracket: "bracket",
};

async function syncDecksFromPlaygroup(env, decksByUsername) {
  const { results: tracked } = await env.DB.prepare(
    `SELECT id, playgroup_deck_id, archived, color_identity, ${Object.keys(SYNCED_DECK_DETAIL_FIELDS).join(", ")}
     FROM decks WHERE playgroup_deck_id IS NOT NULL`
  ).all();
  const byPgId = new Map(tracked.map(d => [d.playgroup_deck_id, d]));

  const stmts = [];
  for (const decks of Object.values(decksByUsername)) {
    for (const d of decks) {
      const row = byPgId.get(String(d.id));
      if (!row) continue;
      const changes = {};
      const liveArchived = d.archived ? 1 : 0;
      if (row.archived !== liveArchived) changes.archived = liveArchived;
      // d.color_identity here is already the canonical string (see
      // computeRosterDiff below) -- compared directly against the stored
      // value, no re-derivation.
      if (d.color_identity !== null && d.color_identity !== row.color_identity) changes.color_identity = d.color_identity;
      for (const [column, field] of Object.entries(SYNCED_DECK_DETAIL_FIELDS)) {
        const live = d[field] ?? null;
        if (live !== row[column]) changes[column] = live;
      }
      const columns = Object.keys(changes);
      if (columns.length === 0) continue;
      stmts.push(env.DB.prepare(`UPDATE decks SET ${columns.map(c => `${c} = ?`).join(", ")} WHERE id = ?`)
        .bind(...columns.map(c => changes[c]), row.id));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
}

// Returns the raw "world according to playgroup.gg" -- every member (not
// just tracked ones, so the app can preview what a brand-new player would
// bring in) and every member's full deck list, independent of games played.
// This Worker doesn't attempt to diff anything itself -- same division of
// responsibility as /playgroup-games: Worker supplies the raw playgroup.gg
// data, app.js compares it against what's already in D1 (fetched via
// GET /players).
async function computeRosterDiff(env, ctx) {
  const userIdToPlayer = await getUserIdToPlayerMap(env);

  const membersRes = await pgFetch(`/playgroups/${PLAYGROUP_ID}/members`, env);
  if (!membersRes.ok) throw new Error(`playgroup members failed: HTTP ${membersRes.status}`);
  const rawMembers = await membersRes.json();

  const members = rawMembers.map(m => ({
    user_id: m.user_id,
    username: m.username,
    tracked: m.user_id in userIdToPlayer,
    mapped_player: userIdToPlayer[m.user_id] || null,
    joined_at: m.joined_at,
  }));

  const lookups = members.slice(0, MAX_MEMBER_DECK_LOOKUPS_PER_RUN);
  const decksByUsername = {};
  await Promise.all(lookups.map(async m => {
    const res = await pgFetch(`/users/${m.user_id}/decks?include_archived=true`, env);
    if (!res.ok) return;
    const decks = await res.json();
    decksByUsername[m.username] = decks.map(d => ({
      id: d.id,
      name: d.name,
      commander_name: d.commander ? d.commander.name : d.name,
      power_level: typeof d.power_level === "number" ? d.power_level : null,
      bracket: d.bracket ?? null,
      archived: !!d.archived,
      color_identity: toCanonicalColorString(d.color_identity),
      commander_scryfall_id: (d.commander && d.commander.scryfall_id) || null,
      commander_art_url: (d.commander && d.commander.art_crop_url) || null,
      partner_name: (d.partner && d.partner.name) || null,
      partner_art_url: (d.partner && d.partner.art_crop_url) || null,
      decklist_url: d.decklist_url || null,
    }));
  }));

  const syncPromise = syncDecksFromPlaygroup(env, decksByUsername)
    .catch(err => console.error("decks sync from playgroup.gg failed:", err));
  if (ctx) ctx.waitUntil(syncPromise); else await syncPromise;

  return {
    generated_at: new Date().toISOString(),
    known_players: [...new Set(Object.values(userIdToPlayer))],
    members,
    decks_by_username: decksByUsername,
    debug: {
      total_members: members.length,
      member_deck_lookups_made: lookups.length,
      member_deck_lookups_truncated: Math.max(0, members.length - lookups.length),
      approx_subrequests: 1 + lookups.length,
    },
  };
}

async function handleRosterDiff(env, ctx) {
  let data;
  try {
    data = await computeRosterDiff(env, ctx);
  } catch (err) {
    return jsonResponse({ error: "Failed to read playgroup.gg roster", detail: err.message }, 502);
  }

  return jsonResponse(data, 200, { "Cache-Control": "no-store" });
}

// ---------- GET /players, /games, /rankings, /deck-win-rates : D1 reads ----------
// app.js reads /players and /games directly; the Discord scripts read
// /deck-win-rates (see scripts/discord_report.py); /rankings is
// currently unused by anything. See cloudflare-worker/schema.sql for the
// table layout and the migration plan doc for the full rationale.

// A deck's "current power": the most recent logged game's calculated
// strength, falling back to its baseline -- same fallback behavior as
// Current Deck Strength's own IFERROR(LOOKUP(...), baseline) formula.
// "Most recent" is g.id DESC (insertion order), not game_num DESC, since
// game_num resets per season and isn't comparable across seasons.
//
// decks.bracket is a manual "this deck is now bracket N" declaration (set
// via POST /decks/bracket -- see handleDeckBracketWrite), for a deck that's
// moved brackets before any game has been logged there yet. It only takes
// over "power" while it disagrees with the most recently *logged* game's
// bracket -- the same reset-to-the-new-bracket's-floor rule
// handleGamesWrite already applies when a submitted game's bracket differs
// from the deck's previous one (see the comment there), just triggered
// here by a manual declaration instead of a new game. The moment a real
// game gets logged at that bracket, the two agree and the override quietly
// stops mattering -- real game data always wins over a manual guess.
// With nothing declared here, the bracket the owner set on playgroup.gg
// (decks.playgroup_bracket, which playgroup.gg fills from Archidekt) is used
// the same way -- see applyPlaygroupBracket.
//
// A newly declared bracket that no logged game has played at yet stands in
// for the deck's power until one does. Shared by /players and the live
// table's check so both always agree on a deck's power.
function isBracketPending(d) {
  if (d.bracket_override == null) return false;
  // A deck with no games yet was added at a bracket (baseline_power), so
  // playgroup.gg saying the same one is nothing new.
  const playsAt = d.last_logged_bracket ?? (d.bracket_source === "playgroup" ? Math.floor(d.computed_power) : null);
  return d.bracket_override !== playsAt;
}

// A deck row with playgroup.gg's bracket standing in where the app has no
// declaration of its own. bracket_source: "app" (the pencil in the Vault),
// "playgroup", or null when neither has one. Runs before applyBracketFloor.
function applyPlaygroupBracket(d) {
  if (d.bracket_override != null) return { ...d, bracket_source: "app" };
  const pg = validBracket(d.playgroup_bracket);
  return pg ? { ...d, bracket_override: pg, bracket_source: "playgroup" } : { ...d, bracket_source: null };
}

function validBracket(b) {
  return Number.isInteger(b) && b >= 1 && b <= 5 ? b : null;
}

function effectiveDeckPower(d) {
  return isBracketPending(d) ? d.bracket_override : d.computed_power;
}

// includeInactive is only ever true for the admin (see handlePlayers), so
// Players & Decks can list inactive players with a switch to bring them
// back. Everyone else -- and scripts/discord_report.py -- only ever gets
// active players.
async function computePlayersData(env, { includeInactive = false } = {}) {
  const { results: playerRows } = await env.DB.prepare(
    `SELECT id, name, playgroup_username, active FROM players
     WHERE playgroup_user_id IS NOT NULL ${includeInactive ? "" : "AND active = 1"} ORDER BY id`
  ).all();

  // What carries over from season to season is a deck's strength and bracket
  // (computed_power, last_logged_bracket below -- deliberately any season).
  // Everything else about a deck's record starts clean: the combo-watch
  // window and the logged-game count only look at the current season (?1).
  const seasonId = await getCurrentSeasonId(env);

  const { results: deckRows } = await env.DB.prepare(`
    SELECT d.id, d.player_id, d.name, d.playgroup_deck_id, d.archived, d.new_deck,
           d.potential_bracket_4, d.bracket AS bracket_override, d.playgroup_bracket, d.color_identity, d.decklist_url,
           (SELECT gr.bracket FROM game_results gr JOIN games g ON g.id = gr.game_id
            WHERE gr.deck_id = d.id ORDER BY g.id DESC LIMIT 1) AS last_logged_bracket,
           COALESCE(
             (SELECT gr.game_calculated_deck_strength
              FROM game_results gr JOIN games g ON g.id = gr.game_id
              WHERE gr.deck_id = d.id
              ORDER BY g.id DESC LIMIT 1),
             d.baseline_power
           ) AS computed_power,
           -- Last 5 logged games THIS SEASON, most recent first -- see the
           -- comboFlagged comment below for what this feeds.
           (SELECT COUNT(*) FROM (
              SELECT gr.early_two_card_combo AS c FROM game_results gr JOIN games g ON g.id = gr.game_id
              WHERE gr.deck_id = d.id AND g.season_id = ?1 ORDER BY g.id DESC LIMIT 5
            )) AS combo_window_size,
           (SELECT COUNT(*) FROM (
              SELECT gr.early_two_card_combo AS c FROM game_results gr JOIN games g ON g.id = gr.game_id
              WHERE gr.deck_id = d.id AND g.season_id = ?1 ORDER BY g.id DESC LIMIT 5
            ) WHERE c = 1) AS combo_flagged_count,
           -- Total logged games this season (no LIMIT) -- distinct from
           -- combo_window_size above, which is capped at 5. Feeds the
           -- Players & Decks nameplate's "Logged N games" subtitle.
           (SELECT COUNT(*) FROM game_results gr JOIN games g ON g.id = gr.game_id
            WHERE gr.deck_id = d.id AND g.season_id = ?1) AS games_logged
    FROM decks d
    ORDER BY d.id
  `).bind(seasonId).all();

  const bracketChecks = await readBracketChecks(env);
  const decksByPlayer = {};
  for (const row of deckRows) {
    const d = applyBracketFloor(applyPlaygroupBracket(row), bracketChecks.get(row.id));
    const bracketPending = isBracketPending(d);
    (decksByPlayer[d.player_id] ||= []).push({
      id: d.id,
      name: d.name,
      power: effectiveDeckPower(d),
      bracket: d.bracket_override,
      bracketPending,
      // Where that bracket came from, and the two it's picked from: the
      // app's own declaration (what the pencil edits) and playgroup.gg's.
      bracketSource: d.bracket_source,
      declaredBracket: row.bracket_override ?? null,
      playgroupBracket: validBracket(row.playgroup_bracket),
      bracketCheck: {
        ...bracketCheckView(bracketChecks.get(d.id), d.decklist_url || bracketChecks.get(d.id)?.url, d.bracket_raised_from),
        listedTooLow: bracketListedTooLow(row, bracketChecks.get(d.id)),
      },
      // Explicitly maintained (decks.new_deck), not inferred from
      // game_results -- see schema.sql. Set Up Pod exempts these from the
      // power-spread check (see evaluatePod in app.js): baseline_power is
      // an unconfirmed estimate until this deck's first game is logged.
      newDeck: !!d.new_deck,
      // Curated list of decks even eligible for the combo checkbox in
      // Games to Update (see isValidGamePayload/handleGamesWrite) -- most
      // decks never would be.
      potentialBracket4: !!d.potential_bracket_4,
      // Read-time-only signal, never written back to decks.bracket and
      // never resets power (see the reset-to-floor comment on
      // bracketChanged in handleGamesWrite for why that's deliberate) --
      // 3+ of the last 5 logged games flagged early_two_card_combo just
      // surfaces a badge in app.js. comboWindowSize lets the UI show "3/3"
      // honestly instead of "3/5" for a deck with fewer than 5 games yet.
      comboFlagged: d.combo_flagged_count >= 3,
      comboFlaggedCount: d.combo_flagged_count,
      comboWindowSize: d.combo_window_size,
      playgroupId: d.playgroup_deck_id,
      archived: !!d.archived,
      // NULL ("never captured") vs. "" (confirmed colorless) vs. a real
      // string of letters -- see schema.sql's color_identity comment.
      // Passed straight through, never derived here.
      colorIdentity: d.color_identity,
      gamesLogged: d.games_logged,
    });
  }

  // Pinned trophies, shown on the Player Win Rates tab. In their own
  // try/catch so a problem reading them can never take down /players, which
  // the whole app and scripts/discord_report.py depend on. Pins on a
  // since-retired achievement are skipped here rather than deleted.
  const pinsByPlayer = {};
  try {
    const { results: pinRows } = await env.DB.prepare(
      "SELECT player_id, achievement_id FROM trophy_pins ORDER BY player_id, position"
    ).all();
    for (const r of pinRows) {
      const a = ACHIEVEMENT_BY_ID.get(r.achievement_id);
      if (!a) continue;
      (pinsByPlayer[r.player_id] ||= []).push({ id: a.id, title: a.title, emblem: emblemUrl(a.emblem) });
    }
  } catch (err) {
    console.error("Failed to read trophy pins for /players:", err);
  }

  // playerRows is already scoped to playgroup_user_id IS NOT NULL (see the
  // query above) -- a player with no linked playgroup.gg account (never
  // played, etc.) never appears here or anywhere downstream of it, and
  // neither does an inactive one unless includeInactive is set.
  const players = playerRows.map(p => ({
    id: p.id,
    name: p.name,
    active: !!p.active,
    playgroupUsername: p.playgroup_username,
    decks: decksByPlayer[p.id] || [],
    pinnedTrophies: pinsByPlayer[p.id] || [],
  }));

  return { generated_at: new Date().toISOString(), players };
}

async function handlePlayers(env, session) {
  let data;
  try {
    data = await computePlayersData(env, { includeInactive: await isAdmin(env, session) });
  } catch (err) {
    return jsonResponse({ error: "Failed to read players from D1", detail: err.message }, 500);
  }
  return jsonResponse(data, 200, { "Cache-Control": "no-store" });
}

// One row per player per game, joined out to plain values -- the D1
// equivalent of today's gameLogSeason3Rows (extractGameLogFromWorkbook),
// but with every game_results column, not just the handful app.js
// currently reads.
async function computeGamesData(env) {
  const { results } = await env.DB.prepare(`
    SELECT g.id AS game_id, g.season_id, s.label AS season_label, g.game_num,
           g.played_at, g.pod_size, g.playgroup_game_id, g.land_denial,
           p.name AS player, gr.deck_id, d.name AS commander,
           gr.commander_strength, gr.result, gr.place, gr.knockouts, gr.tov,
           gr.pop_off, gr.disruptions, gr.recoveries, gr.games_clearly_behind,
           gr.bracket, gr.adjusted_pod_size_score, gr.knockout_score,
           gr.deck_strength_differential, gr.win_probability, gr.player_score,
           gr.normalized_player_score, gr.normalized_tov, gr.deck_resilience_score,
           gr.game_calculated_deck_strength
    FROM game_results gr
    JOIN games g ON g.id = gr.game_id
    JOIN seasons s ON s.id = g.season_id
    JOIN players p ON p.id = gr.player_id
    JOIN decks d ON d.id = gr.deck_id
    WHERE p.playgroup_user_id IS NOT NULL AND p.active = 1
    ORDER BY g.id, p.name
  `).all();

  const games = results.map(r => ({
    gameId: r.game_id,
    seasonId: r.season_id,
    seasonLabel: r.season_label,
    gameNum: r.game_num,
    date: r.played_at,
    podSize: r.pod_size,
    playgroupGameId: r.playgroup_game_id,
    landDenial: r.land_denial === 1,
    player: r.player,
    // The deck's own id alongside its name -- app.js's deck tally matches
    // games to a deck by this (see isDeckGameRow in deck-tally.js), since
    // one player can have two decks with the same commander name.
    deckId: r.deck_id,
    commander: r.commander,
    commanderStrength: r.commander_strength,
    result: r.result,
    place: r.place,
    knockouts: r.knockouts,
    tov: r.tov,
    popOff: r.pop_off,
    disruptions: r.disruptions,
    recoveries: r.recoveries,
    gamesClearlyBehind: r.games_clearly_behind,
    bracket: r.bracket,
    adjustedPodSizeScore: r.adjusted_pod_size_score,
    knockoutScore: r.knockout_score,
    deckStrengthDifferential: r.deck_strength_differential,
    winProbability: r.win_probability,
    playerScore: r.player_score,
    normalizedPlayerScore: r.normalized_player_score,
    normalizedTov: r.normalized_tov,
    deckResilienceScore: r.deck_resilience_score,
    gameCalculatedDeckStrength: r.game_calculated_deck_strength,
  }));

  // currentSeasonId is the season for playgroup.gg's active league, which
  // can be a season with no games yet -- the client scopes standings to it
  // instead of guessing "highest season among these rows", so a brand-new
  // season reads as empty rather than showing the last one.
  // Sequential, not parallel: resolving the current season can create its
  // row, and the list below has to include it.
  const currentSeasonId = await getCurrentSeasonId(env);
  const { results: seasonRows } = await env.DB.prepare("SELECT id, label, closed_at FROM seasons ORDER BY id").all();
  const seasons = seasonRows.map(s => ({ id: s.id, label: s.label, closedAt: s.closed_at }));

  return { generated_at: new Date().toISOString(), currentSeasonId, seasons, games };
}

async function handleGames(env) {
  let data;
  try {
    data = await computeGamesData(env);
  } catch (err) {
    return jsonResponse({ error: "Failed to read games from D1", detail: err.message }, 500);
  }
  return jsonResponse(data, 200, { "Cache-Control": "no-store" });
}

// Direct port of computePlayerAdjustedWinRate in app.js -- verified exact
// against the spreadsheet's own cached Player Adjusted Ranks values
// earlier this session. j/k/m here are adjusted_pod_size_score/
// knockout_score/win_probability, kept short to stay visually close to
// the formula it mirrors.
//
// Each game counts by its weight (w: 1, or LAND_DENIAL_WEIGHT for a land
// denial game) -- every count and average below is weighted, which with
// all weights 1 is exactly the sheet's formula. wins/losses stay plain
// game counts: a land denial win is still one win on the record.
function computePlayerAdjustedWinRate(rows) {
  const w = g => gameWeight(g.land_denial);
  const sum = (list, f) => list.reduce((s, g) => s + w(g) * f(g), 0);
  const wins = rows.filter(g => g.result === 1);
  const losses = rows.filter(g => g.result === 0);
  const C = sum(wins, () => 1), D = sum(losses, () => 1);
  const F = sum(wins, g => g.j);
  const avgJLosses = D ? sum(losses, g => g.j) / D : 0;
  const G = (1 - (avgJLosses * -1)) * D;
  const H = (F + G) ? F / (F + G) : 0;
  const I = C ? sum(rows, g => g.k) / (C + D) : 0;
  const avgMWins = C ? sum(wins, g => g.m) / C : 0;
  const Jagg = (1 - (avgMWins - 0.5)) * C;
  const avgMLosses = D ? sum(losses, g => g.m) / D : 0;
  const Kagg = (1 + (avgMLosses - 0.5)) * D;
  const L = (Jagg + Kagg) ? Jagg / (Jagg + Kagg) : 0;
  const B = H * 0.3 + I * 0.2 + L * 0.5;
  return { rate: B, wins: wins.length, losses: losses.length };
}

// seasonId is required -- made season-selectable (rather than always
// MAX(season_id)) so GET /achievements can rank a specific past season
// too, same as every other achievement already supports via its own
// ?season= param. Same "one season at a time" rule app.js's
// gameLogRowsFromD1 and discord_report.py's current_season_games already
// established (Player Adjusted Ranks has never combined seasons).
async function computeRankingsData(env, seasonId) {
  const { results: playerRows } = await env.DB.prepare(
    "SELECT id, name FROM players WHERE playgroup_user_id IS NOT NULL AND active = 1 ORDER BY id"
  ).all();
  const { results: gameRows } = await env.DB.prepare(`
    SELECT p.name AS player, gr.result, g.land_denial,
           gr.adjusted_pod_size_score AS j, gr.knockout_score AS k, gr.win_probability AS m
    FROM game_results gr
    JOIN players p ON p.id = gr.player_id
    JOIN games g ON g.id = gr.game_id
    WHERE g.season_id = ?
  `).bind(seasonId).all();

  const byPlayer = {};
  for (const row of gameRows) {
    (byPlayer[row.player] ||= []).push(row);
  }

  const rankings = playerRows
    .map(p => ({ playerId: p.id, player: p.name, ...computePlayerAdjustedWinRate(byPlayer[p.name] || []) }))
    .sort((a, b) => b.rate - a.rate);

  return { generated_at: new Date().toISOString(), rankings };
}

async function handleRankings(env) {
  let data;
  try {
    data = await computeRankingsData(env, await getCurrentSeasonId(env));
  } catch (err) {
    return jsonResponse({ error: "Failed to compute rankings from D1", detail: err.message }, 500);
  }
  return jsonResponse(data, 200, { "Cache-Control": "no-store" });
}

// Deck Win Rates: plain COUNT/SUM grouped by deck, and separately by
// player for the subtotal rows -- confirmed via direct inspection that
// the spreadsheet's own version is exactly this (COUNTIFS/IFERROR), not a
// PivotTable as earlier assumed. Nested (player -> its decks) rather than
// the spreadsheet's flat "player row then indented deck rows" layout,
// since JSON has no reason to imitate that convention.
// seasonId scopes the games/wins counted to one season, same "current
// season, never combined across seasons" rule computeRankingsData already
// follows -- decks that carried over from a prior season used to have that
// season's game_results counted in here too (LEFT JOIN game_results with no
// games/season_id join at all), inflating the games/wins shown for the
// active season with the prior season's numbers mixed in.
async function computeDeckWinRatesData(env, seasonId) {
  const { results: deckRows } = await env.DB.prepare(`
    SELECT d.id AS deck_id, d.player_id, p.name AS player, d.name AS deck,
           COUNT(gr.result) AS games_played,
           COALESCE(SUM(CASE WHEN gr.result = 1 THEN 1 ELSE 0 END), 0) AS wins,
           AVG(s.mulligans_taken) AS avg_mulligans,
           AVG(CASE WHEN gr.result = 1 THEN g.total_rounds END) AS avg_winning_turn,
           MAX(g.played_at) AS last_played,
           (SELECT gr2.elo_rating FROM game_results gr2 JOIN games g2 ON g2.id = gr2.game_id
             WHERE gr2.deck_id = d.id AND g2.season_id = ? AND gr2.elo_rating IS NOT NULL
             ORDER BY g2.played_at DESC, g2.id DESC LIMIT 1) AS elo_rating
    FROM decks d
    JOIN players p ON p.id = d.player_id
    LEFT JOIN game_results gr ON gr.deck_id = d.id
      AND gr.game_id IN (SELECT id FROM games WHERE season_id = ?)
    LEFT JOIN games g ON g.id = gr.game_id
    LEFT JOIN game_event_stats s ON s.game_id = gr.game_id AND s.player_id = gr.player_id
    WHERE p.playgroup_user_id IS NOT NULL AND p.active = 1
    GROUP BY d.id
    ORDER BY d.id
  `).bind(seasonId, seasonId).all();

  // Each deck's most common way of winning this season. Ties go to the
  // win_con that came up first alphabetically, just so it's stable.
  const { results: winConRows } = await env.DB.prepare(`
    SELECT gr.deck_id, g.win_con, COUNT(*) AS n
    FROM game_results gr JOIN games g ON g.id = gr.game_id
    WHERE g.season_id = ? AND gr.result = 1 AND g.win_con IS NOT NULL
    GROUP BY gr.deck_id, g.win_con
    ORDER BY gr.deck_id, n DESC, g.win_con
  `).bind(seasonId).all();
  const topWinConByDeck = {};
  for (const r of winConRows) if (!(r.deck_id in topWinConByDeck)) topWinConByDeck[r.deck_id] = r.win_con;

  const { results: playerRows } = await env.DB.prepare(`
    SELECT p.id AS player_id, p.name AS player,
           COUNT(gr.result) AS games_played,
           COALESCE(SUM(CASE WHEN gr.result = 1 THEN 1 ELSE 0 END), 0) AS wins
    FROM players p
    LEFT JOIN game_results gr ON gr.player_id = p.id
      AND gr.game_id IN (SELECT id FROM games WHERE season_id = ?)
    WHERE p.playgroup_user_id IS NOT NULL AND p.active = 1
    GROUP BY p.id
    ORDER BY p.id
  `).bind(seasonId).all();

  const decksByPlayer = {};
  for (const d of deckRows) {
    (decksByPlayer[d.player_id] ||= []).push({
      deck: d.deck,
      gamesPlayed: d.games_played,
      wins: d.wins,
      winRate: d.games_played ? d.wins / d.games_played : 0,
      // Season-only, from this season's logged games -- not playgroup.gg's
      // own Deck averages, which span every game the deck ever played.
      avgMulligans: d.avg_mulligans,
      avgWinningTurn: d.avg_winning_turn,
      topWinCon: topWinConByDeck[d.deck_id] ?? null,
      lastPlayed: d.last_played,
      eloRating: d.elo_rating,
    });
  }

  const players = playerRows.map(p => ({
    player: p.player,
    gamesPlayed: p.games_played,
    wins: p.wins,
    winRate: p.games_played ? p.wins / p.games_played : 0,
    decks: decksByPlayer[p.player_id] || [],
  }));

  return { generated_at: new Date().toISOString(), players };
}

// ---------- GET /internal/player-decks (Amass pod bridge) ----------
// For archidekt-trading-app's "Your pod decks" card: one player's decks
// this season with their records, looked up by Discord id (both apps sign
// in with Discord). Guarded by POD_BRIDGE_KEY in X-Pod-Bridge-Key -- a
// secret only the two workers hold, the reverse direction of
// SEASON_ANNOUNCE_API_KEY. Read-only, one player at a time.
// One player's active decks with this season's record -- the Amass pod
// bridge below and My Decks (GET /my-decks) both read it.
async function playerDeckRecords(env, playerId) {
  const seasonId = await getCurrentSeasonId(env);
  const { results } = await env.DB.prepare(`
    SELECT d.id AS deck_id, d.name, d.color_identity, COALESCE(d.bracket, d.playgroup_bracket) AS bracket, d.commander_art_url, d.partner_art_url,
           COUNT(gr.result) AS games_played,
           COALESCE(SUM(CASE WHEN gr.result = 1 THEN 1 ELSE 0 END), 0) AS wins,
           AVG(g.pod_size) AS avg_pod_size
    FROM decks d
    LEFT JOIN game_results gr ON gr.deck_id = d.id
      AND gr.game_id IN (SELECT id FROM games WHERE season_id = ?)
    LEFT JOIN games g ON g.id = gr.game_id
    WHERE d.player_id = ? AND d.archived = 0
    GROUP BY d.id
    ORDER BY games_played DESC, d.name
  `).bind(seasonId, playerId).all();
  return results.map((d) => ({
    podDeckId: d.deck_id,
    name: d.name,
    colorIdentity: d.color_identity || null,
    bracket: d.bracket ?? null,
    // playgroup.gg's art crops (My Decks' tiles); empty when not synced.
    artUrls: [d.commander_art_url, d.partner_art_url].filter(Boolean),
    gamesPlayed: d.games_played,
    wins: d.wins,
    avgPodSize: d.avg_pod_size ? Math.round(d.avg_pod_size * 10) / 10 : null,
  }));
}

async function handleInternalPlayerDecks(request, env, url) {
  const key = request.headers.get("X-Pod-Bridge-Key");
  if (!key || !env.POD_BRIDGE_KEY || key !== env.POD_BRIDGE_KEY) {
    return jsonResponse({ error: "Not allowed" }, 401);
  }
  const discordId = url.searchParams.get("discordId") || "";
  if (!/^[0-9]{5,25}$/.test(discordId)) return jsonResponse({ error: "Bad discordId" }, 400);
  const player = await env.DB.prepare("SELECT id, name FROM players WHERE discord_user_id = ?").bind(discordId).first();
  if (!player) return jsonResponse({ player: null, decks: [] }, 200, { "Cache-Control": "no-store" });
  const decks = (await playerDeckRecords(env, player.id)).map(({ bracket, artUrls, ...d }) => d);
  return jsonResponse({ player: { name: player.name }, decks }, 200, { "Cache-Control": "no-store" });
}

// ---------- GET /deck-builder/candidates (Build a Deck) ----------
// Everything app.js needs to build a deck for one commander at one bracket:
// EDHREC's cards for that commander measured only among decks at that
// bracket, the shape of that bracket's average deck, each card's Scryfall
// facts (oracle id, type, Game Changer flag, price), and which of them the
// signed-in player owns -- the last from archidekt-trading-app's collection
// mirror (POST /api/internal/collection-match, COLLECTION_BRIDGE_KEY). The
// build itself (scoring, slot filling, bracket check) runs in the browser,
// in deck-builder.js, so changing the budget or a toggle costs no requests.
//
// The EDHREC + Scryfall part is the same for everyone, so it's cached in
// DECK_CACHE per commander + bracket for a week -- KV rather than the Cache
// API, which does nothing on this workers.dev deployment (see
// isRateLimited). That's one KV write per commander + bracket per week,
// nowhere near the daily write budget. A commander EDHREC doesn't know is
// NOT cached, so a typo can't spend a write. Ownership is never cached:
// it's read fresh on every build.
//
// Each candidate also carries massLandDenial and extraTurn, from two
// Scryfall Tagger searches (otag:mass-land-denial, otag:extra-turn) that
// are the same for every commander, so they're run once and kept in KV
// under their own key for a week. If either search fails the candidates go
// out with tagsChecked: false and are NOT cached, so the next build retries
// instead of serving unflagged cards for a week -- and the page shows
// those two checks as "not checked", never as passing.
const DECK_BUILDER_BRACKET_SLUGS = { 1: "exhibition", 2: "core", 3: "upgraded", 4: "optimized", 5: "cedh" };
const DECK_BUILDER_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const DECK_BUILDER_USER_AGENT = "mtg-pod-validator-relay (+small playgroup app)";
const EDHREC_JSON_BASE = "https://json.edhrec.com/pages";
const SCRYFALL_API_BASE = "https://api.scryfall.com";
// v2: candidates carry massLandDenial/extraTurn. v3: commander carries cmc
// (Build a Deck sums a combo's mana cost, and a combo can use the commander).
// v4: candidates carry roles (ramp/draw/removal/wipe/protection) and
// edhrecRank.
const DECK_BUILDER_CACHE_VERSION = "v4";
const DECK_BUILDER_TAGS_CACHE_KEY = "deckbuilder:tags:v1";
const DECK_BUILDER_TAGS = { massLandDenial: "mass-land-denial", extraTurn: "extra-turn" };
// Build a Deck's roles, each from one Scryfall Tagger tag searched within
// the commander's color identity. The full results are far too big to page
// through in one invocation (otag:removal alone is ~6,200 cards in five
// colors, 36 pages; all five roles ~85 pages against Workers' 50-subrequest
// limit), so each search is ordered by EDHREC rank and only its first
// DECK_BUILDER_ROLE_PAGES pages are read: that covers the popular cards
// EDHREC suggests. A candidate ranked past the last card read can't be
// answered from Tagger, so its role comes from keyword rules on its oracle
// text instead (deckBuilderKeywordRoles). Cached per color identity in KV
// for a week, so most builds spend no requests on roles at all.
const DECK_BUILDER_ROLE_TAGS = { ramp: "ramp", draw: "draw", removal: "removal", wipe: "board-wipe", protection: "protection" };
const DECK_BUILDER_ROLE_PAGES = 4;
// At most this many role pages per build: two whole roles. Each role is
// cached on its own, so a color identity's five roles fill in over about
// three builds instead of one burst of 20 requests (see scryfallFetch for
// why that burst broke builds). Roles not fetched yet come from keywords.
const DECK_BUILDER_ROLE_PAGE_BUDGET = 8;
const DECK_BUILDER_ROLES_CACHE_PREFIX = "deckbuilder:roles:v2";
const DECK_BUILDER_TEMPLATE_KEYS = ["creature", "instant", "sorcery", "artifact", "enchantment", "planeswalker", "battle", "land", "basic", "nonbasic"];

// EDHREC's page slug for a commander: "Atraxa, Praetors' Voice" ->
// "atraxa-praetors-voice". A double-faced commander uses its front face.
// Same rule as archidekt-trading-app's edhrecSlug (no shared module across
// the two repos -- keep them matching by hand).
function edhrecSlug(name) {
  return String(name || "")
    .split(" // ")[0]
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’,.]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// EDHREC names a commander pair's page in one order; the other order
// answers 200 with only { redirect: "/commanders/<other order>/<bracket>" }
// (the same for average-decks/). Checked Nov 2026 on 13 pairs. One redirect
// is followed, and only to another page of the same kind.
const EDHREC_REDIRECT_RE = /^\/(commanders|average-decks)\/[a-z0-9-]+(\/[a-z]+)?$/;

async function edhrecJson(path, followRedirect = true) {
  const res = await fetch(`${EDHREC_JSON_BASE}/${path}`, {
    headers: { "User-Agent": DECK_BUILDER_USER_AGENT, Accept: "application/json" },
  });
  // EDHREC answers an unknown page with 403 (an S3 AccessDenied), not 404.
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`EDHREC didn't answer (HTTP ${res.status})`);
  const data = await res.json();
  if (data && typeof data.redirect === "string" && Object.keys(data).length === 1) {
    const kind = path.split("/")[0];
    if (!followRedirect || !EDHREC_REDIRECT_RE.test(data.redirect) || !data.redirect.startsWith(`/${kind}/`)) return null;
    return edhrecJson(`${data.redirect.slice(1)}.json`, false);
  }
  return data;
}

// Front face's type, so a modal double-faced "Instant // Land" counts as the
// instant it's cast as -- the way EDHREC's own type counts treat it.
function deckBuilderPrimaryType(typeLine) {
  const t = String(typeLine || "").split(" // ")[0];
  if (/\bLand\b/.test(t)) return "land";
  if (/\bCreature\b/.test(t)) return "creature";
  if (/\bPlaneswalker\b/.test(t)) return "planeswalker";
  if (/\bBattle\b/.test(t)) return "battle";
  if (/\bInstant\b/.test(t)) return "instant";
  if (/\bSorcery\b/.test(t)) return "sorcery";
  if (/\bArtifact\b/.test(t)) return "artifact";
  if (/\bEnchantment\b/.test(t)) return "enchantment";
  return "other";
}

// Every Scryfall request goes through here. Scryfall asks for 50-100 ms
// between requests and answers 429 to clients that send too many; the
// relay's requests all leave from Cloudflare, so the spacing is kept across
// every call in an invocation, not just between pages of one search.
//
// Learned the hard way (2026-11-05): with role tagging, a cold build sent
// ~25 Scryfall requests in a row, Scryfall answered 429, and the card
// lookup every build needs failed -- and since a failed build caches
// nothing, every retry sent the same burst again. So:
//   - essential: true (the card lookup) retries twice, patiently;
//     everything else retries once.
//   - a 429 that survives its retries starts a backoff
//     (SCRYFALL_BACKOFF_MS): optional searches (bracket tags, roles) are
//     skipped until it ends, here and -- via a KV marker, see
//     scryfallBackingOff -- in every other isolate.
const SCRYFALL_THROTTLE = { last: 0, gapMs: 100, backoffUntil: 0 };
const SCRYFALL_BACKOFF_MS = 2 * 60 * 1000;
const SCRYFALL_BACKOFF_KEY = "deckbuilder:scryfall-backoff";

async function scryfallFetch(url, init = {}, { essential = false } = {}) {
  const headers = { "User-Agent": DECK_BUILDER_USER_AGENT, Accept: "application/json", ...(init.headers || {}) };
  const retries = essential ? 2 : 1;
  for (let attempt = 0; ; attempt++) {
    const wait = SCRYFALL_THROTTLE.last + SCRYFALL_THROTTLE.gapMs - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    SCRYFALL_THROTTLE.last = Date.now();
    const res = await fetch(url, { ...init, headers });
    if (res.status !== 429) return res;
    if (attempt >= retries) {
      SCRYFALL_THROTTLE.backoffUntil = Date.now() + SCRYFALL_BACKOFF_MS;
      return res;
    }
    const retryAfter = Number(res.headers && res.headers.get && res.headers.get("Retry-After"));
    const backoff = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 5) * 1000 : 1000 * (attempt + 1);
    await new Promise(r => setTimeout(r, backoff));
  }
}

// Whether optional Scryfall searches should wait: a 429 in this isolate,
// or one another isolate recorded in KV (KV's shortest TTL is 60 s, so the
// marker outlives SCRYFALL_BACKOFF_MS a little at worst).
async function scryfallBackingOff(env) {
  if (Date.now() < SCRYFALL_THROTTLE.backoffUntil) return true;
  try {
    return !!(await env.DECK_CACHE.get(SCRYFALL_BACKOFF_KEY));
  } catch {
    return false;
  }
}

// After an optional search failed: if it was Scryfall's rate limit, tell
// the other isolates too.
function recordScryfallBackoff(env, ctx) {
  if (Date.now() >= SCRYFALL_THROTTLE.backoffUntil) return;
  ctx.waitUntil(
    env.DECK_CACHE.put(SCRYFALL_BACKOFF_KEY, "1", { expirationTtl: Math.max(60, Math.round(SCRYFALL_BACKOFF_MS / 1000)) })
      .catch(err => console.error(`scryfall backoff write failed: ${err.message}`))
  );
}

// Lowercased front-face name, for matching a typed commander name to the
// card Scryfall sends back.
function deckBuilderNameKey(name) {
  return String(name || "").split(" // ")[0].trim().toLowerCase();
}

// Cards by Scryfall id, plus (names) cards looked up by exact name in the
// same requests, kept on the result's byName map.
// A failed Scryfall request as an Error the handlers can answer plainly: a
// rate limit (429) is "busy, try again in a minute" with status 503 and
// reason "scryfall-busy", never a bare HTTP code.
function scryfallError(status) {
  const busy = status === 429;
  return Object.assign(
    new Error(busy ? "Scryfall is busy right now (too many requests). Try again in a minute." : `Scryfall didn't answer (HTTP ${status}).`),
    { scryfallStatus: status, busy },
  );
}

async function scryfallCollection(uids, names = []) {
  const byId = new Map();
  byId.byName = new Map();
  const identifiers = [...uids.map(id => ({ id })), ...names.map(name => ({ name }))];
  for (let i = 0; i < identifiers.length; i += 75) {
    // Scryfall asks for 50-100ms between requests.
    const res = await scryfallFetch(`${SCRYFALL_API_BASE}/cards/collection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: identifiers.slice(i, i + 75) }),
    }, { essential: true });
    if (!res.ok) throw scryfallError(res.status);
    const data = await res.json();
    for (const c of data.data || []) {
      byId.set(c.id, c);
      byId.byName.set(deckBuilderNameKey(c.name), c);
    }
  }
  return byId;
}

// Every oracle id a Scryfall search matches, all pages. Scryfall answers a
// search with no results as a 404 error object, which is an empty list
// here, not a failure.
async function scryfallSearchOracleIds(query) {
  const ids = new Set();
  let url = `${SCRYFALL_API_BASE}/cards/search?q=${encodeURIComponent(query)}&unique=cards`;
  for (let page = 0; url && page < 10; page++) {
    const res = await scryfallFetch(url);
    if (res.status === 404) break;
    if (!res.ok) throw new Error(`Scryfall search didn't answer (HTTP ${res.status})`);
    const data = await res.json();
    for (const c of data.data || []) {
      for (const id of [c.oracle_id, ...(c.card_faces || []).map(f => f.oracle_id)]) if (id) ids.add(id.toLowerCase());
    }
    url = data.has_more ? data.next_page : null;
  }
  return ids;
}

// { massLandDenial: Set, extraTurn: Set } of oracle ids, or null if Scryfall
// couldn't be read. Cached in KV for a week once both searches succeed.
// opts.cacheOnly: answer from KV or not at all -- never search Scryfall
// (reading a player's deck; Build a Deck's candidates fill the cache).
async function deckBuilderTags(env, ctx, opts = {}) {
  const cached = await kvGetJson(env, DECK_BUILDER_TAGS_CACHE_KEY, null);
  if (cached && Array.isArray(cached.massLandDenial) && Array.isArray(cached.extraTurn)) {
    return { massLandDenial: new Set(cached.massLandDenial), extraTurn: new Set(cached.extraTurn) };
  }
  if (opts.cacheOnly) return null;
  if (await scryfallBackingOff(env)) return null;
  try {
    const out = {};
    for (const [flag, tag] of Object.entries(DECK_BUILDER_TAGS)) out[flag] = await scryfallSearchOracleIds(`otag:${tag}`);
    const stored = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v]]));
    ctx.waitUntil(
      env.DECK_CACHE.put(DECK_BUILDER_TAGS_CACHE_KEY, JSON.stringify({ ...stored, fetchedAt: new Date().toISOString() }), { expirationTtl: DECK_BUILDER_CACHE_TTL_SECONDS })
        .catch(err => console.error(`deck builder tags cache write failed: ${err.message}`))
    );
    return out;
  } catch (err) {
    console.error(`deck builder tags failed: ${err.message}`);
    recordScryfallBackoff(env, ctx);
    return null;
  }
}

// One Tagger role within a color identity, best EDHREC rank first, at most
// maxPages pages: { ids: oracle ids, throughRank, complete }. throughRank is
// the EDHREC rank of the last card read -- every card ranked at or above it
// has been seen, so "not in ids" really means "not tagged". complete means
// the search ran out (every card seen, ranked or not).
async function scryfallRoleSearch(query, maxPages) {
  const ids = new Set();
  let url = `${SCRYFALL_API_BASE}/cards/search?q=${encodeURIComponent(query)}&order=edhrec&unique=cards`;
  let throughRank = 0;
  let complete = false;
  let pages = 0;
  for (let page = 0; page < maxPages; page++) {
    pages++;
    const res = await scryfallFetch(url);
    if (res.status === 404) { complete = true; break; }
    if (!res.ok) throw new Error(`Scryfall search didn't answer (HTTP ${res.status})`);
    const data = await res.json();
    for (const c of data.data || []) {
      for (const id of [c.oracle_id, ...(c.card_faces || []).map(f => f.oracle_id)]) if (id) ids.add(id.toLowerCase());
      // order=edhrec puts unranked cards last; reaching one means every
      // ranked card has been seen.
      throughRank = c.edhrec_rank == null ? Infinity : Math.max(throughRank, c.edhrec_rank);
    }
    if (!data.has_more) { complete = true; break; }
    url = data.next_page;
  }
  return { ids, throughRank, complete, pages };
}

// "WUBG" -> "wubg"; colorless -> "c". Scryfall's id<= wants the letters.
function deckBuilderIdentityKey(colorIdentity) {
  const letters = "WUBRG".split("").filter(c => String(colorIdentity || "").toUpperCase().includes(c)).join("");
  return letters ? letters.toLowerCase() : "c";
}

// Each role's Tagger answer for one color identity: { roles: { role: answer
// or null }, complete }. A role is null until it's been fetched -- its
// candidates then get that role from keyword rules -- and complete is true
// once all five are in. Cached per role; fetches at most
// DECK_BUILDER_ROLE_PAGE_BUDGET pages per call, stops at the first failure,
// and fetches nothing while Scryfall is rate-limiting the relay.
// opts.cacheOnly: the role lists already in KV, and keyword rules for the
// rest -- never a Scryfall search. Reading a player's deck (the Decks tab,
// its warming, the hourly job) uses this: those reads used to spend up to 8
// search pages each on roles a cold colour identity didn't have yet, and
// several at once tripped Scryfall's rate limit for everyone's builds.
async function deckBuilderRoleTags(env, ctx, colorIdentity, opts = {}) {
  const id = deckBuilderIdentityKey(colorIdentity);
  const roles = {};
  const keyFor = role => `${DECK_BUILDER_ROLES_CACHE_PREFIX}:${id}:${role}`;
  for (const role of Object.keys(DECK_BUILDER_ROLE_TAGS)) {
    const t = await kvGetJson(env, keyFor(role), null);
    roles[role] = t && Array.isArray(t.ids)
      ? { ids: new Set(t.ids), throughRank: t.throughRank == null ? Infinity : t.throughRank, complete: !!t.complete }
      : null;
  }
  const missing = Object.keys(DECK_BUILDER_ROLE_TAGS).filter(r => !roles[r]);
  if (missing.length && !opts.cacheOnly && !(await scryfallBackingOff(env))) {
    let budget = DECK_BUILDER_ROLE_PAGE_BUDGET;
    for (const role of missing) {
      if (budget < DECK_BUILDER_ROLE_PAGES) break;
      let t;
      try {
        t = await scryfallRoleSearch(`otag:${DECK_BUILDER_ROLE_TAGS[role]} id<=${id} f:commander`, DECK_BUILDER_ROLE_PAGES);
      } catch (err) {
        console.error(`deck builder role ${role} failed: ${err.message}`);
        recordScryfallBackoff(env, ctx);
        break;
      }
      budget -= t.pages;
      roles[role] = t;
      // JSON has no Infinity: null stands for "every ranked card seen".
      const stored = { ids: [...t.ids], throughRank: Number.isFinite(t.throughRank) ? t.throughRank : null, complete: t.complete, fetchedAt: new Date().toISOString() };
      ctx.waitUntil(
        env.DECK_CACHE.put(keyFor(role), JSON.stringify(stored), { expirationTtl: DECK_BUILDER_CACHE_TTL_SECONDS })
          .catch(err => console.error(`deck builder role cache write failed: ${err.message}`))
      );
    }
  }
  return { roles, complete: Object.values(roles).every(Boolean) };
}

// Keyword rules for when Tagger can't answer for a card (ranked past what
// was read, or Scryfall unreachable). Deliberately plain: they match the
// common wordings of each role in oracle text, lowercased, and follow
// Tagger's own lines where it draws them -- a board wipe is also removal,
// a counterspell isn't. Checked against Tagger on the 700 most-played cards
// (Nov 2026); see the PR for the numbers. Ramp is only ever read from a
// card's nonland faces: every land "adds" mana, including the back of a
// modal double-faced spell.
const DECK_BUILDER_ROLE_KEYWORDS = {
  ramp: [
    /\badd \{|\badd (one|two|three|x) mana|\badd an amount of/,
    /search your library for [^.]*\b(land|forest|plains|island|swamp|mountain) cards?[^.]*onto the battlefield/,
    /put (a|up to \w+) land cards? from your hand onto the battlefield/,
    /you may play (an|two|\w+) additional lands?/,
    // Treasure you make, not Treasure an opponent gets (An Offer You Can't Refuse).
    /(^|\byou |— |\. )create (a|an|one|two|three|x|\w+) treasure tokens?/m,
  ],
  draw: [
    /\bdraws? (a card|cards|(one|two|three|four|five|six|seven|x|that many) cards)/,
  ],
  removal: [
    // ...but not "exile target creature you control" (Ephemerate's blink).
    /\b(destroy|exile) (up to (one|two|three|\w+) )?(other )?target (\w+ )*?(creature|artifact|enchantment|planeswalker|permanent|battle)s?\b(?! you (control|own))/,
    /\breturn (up to (one|two|\w+) )?(other )?target (\w+ )*?(creature|permanent|artifact|enchantment|planeswalker)s?[^.]* to (its|their) owner'?s'? hands?/,
    /\bdeals? (\d+|x) damage to (any target|(up to (one|two|\w+) )?target (\w+ )*?(creature|planeswalker))/,
    /\bdeals damage equal to [^.]* to (any target|target (\w+ )*?(creature|planeswalker))/,
    /\btarget (\w+ )*?creature gets -(\d+|x)\/-(\d+|x)/,
    /\bfights? (another )?(up to one )?target/,
    /\btarget (player|opponent) sacrifices (a|an) (\w+ )?(creature|artifact|enchantment|planeswalker|permanent)/,
    /\bput target (\w+ )*?(creature|permanent|artifact|enchantment)[^.]* on (the )?(top|bottom) of (its|their) owner'?s'? library/,
  ],
  wipe: [
    /\b(destroy|exile) (all|each) (\w+ )*?(creatures|permanents|artifacts|enchantments|planeswalkers)\b/,
    /\breturn (all|each) (\w+ )*?(creatures|permanents)[^.]* to (its|their) owner'?s'? hands?/,
    /\bdamage[^.]* to each (other )?(creature|nonland permanent)/,
    /\b(all|each) (other )?creatures? gets? -(\d+|x)\/-(\d+|x)/,
    /\bcreatures (your opponents|target player|that player) controls? get -(\d+|x)\/-(\d+|x)/,
    /\beach (player|opponent) sacrifices (all|\w+) (\w+ )?(creatures|permanents|nonland permanents)/,
  ],
  protection: [
    /\b(creatures|permanents|artifacts|planeswalkers|other creatures|other permanents|commanders?) you control (gain|have|get)[^.]*\b(hexproof|indestructible|shroud|protection from)/,
    /\btarget (\w+ )*?(creature|permanent|artifact|planeswalker)( or (\w+ )*?(creature|permanent|artifact|planeswalker))?( you control)? gains? [^.]*\b(hexproof|indestructible|shroud|protection from)/,
    /\b(it|they|those creatures|those permanents|that creature|that permanent) gains? [^.]*\b(hexproof|indestructible|shroud|protection from)/,
    /\b(equipped|enchanted) (creature|permanent)[^.]*\b(hexproof|indestructible|shroud|protection from)/,
    /\byou (have|gain) (hexproof|shroud|protection)/,
    /\bphases? out\b/,
  ],
};

// Wording that mentions drawing without drawing anything: "whenever an
// opponent draws a card" (Smothering Tithe), "if you would draw a card"
// (Laboratory Maniac). Struck out before the draw rules run.
const DECK_BUILDER_NOT_DRAW = /\b(whenever|each time|if|when) [^.,]*\bdraws? (a|an|their|your|one|two|\w+) [^.,]*cards?[^.,]*,|\bwould draw\b[^.,]*/g;

// faces: [{ text, typeLine }] -- one per card face (one for a normal card).
function deckBuilderKeywordRoles(faces) {
  const roles = new Set();
  for (const face of faces || []) {
    const text = String(face.text || "").toLowerCase();
    const isLand = /\bLand\b/.test(String(face.typeLine || ""));
    const drawText = text.replace(DECK_BUILDER_NOT_DRAW, " ");
    for (const [role, rules] of Object.entries(DECK_BUILDER_ROLE_KEYWORDS)) {
      if (role === "ramp" && isLand) continue;
      if (rules.some(re => re.test(role === "draw" ? drawText : text))) roles.add(role);
    }
    // Overload (Cyclonic Rift, Vandalblast) turns "target" into "each", so
    // an overload card that removes is a wipe.
    if (/\boverload\b/.test(text) && DECK_BUILDER_ROLE_KEYWORDS.removal.some(re => re.test(text))) roles.add("wipe");
  }
  // Tagger counts a board wipe as removal too.
  if (roles.has("wipe")) roles.add("removal");
  return [...roles];
}

// A candidate's roles: Tagger's answer wherever it covers the card,
// keyword rules wherever it doesn't. Also says which decided each role, so
// the response can report how much came from Tagger.
function deckBuilderCardRoles(oracleId, edhrecRank, faces, roleTags) {
  const roles = [];
  let fromKeywords = 0;
  let keywordRoles = null;
  for (const role of Object.keys(DECK_BUILDER_ROLE_TAGS)) {
    const t = roleTags ? roleTags[role] : null;
    const covered = t && (t.complete || (edhrecRank != null && edhrecRank <= t.throughRank));
    let has;
    if (covered) has = t.ids.has(oracleId);
    else {
      keywordRoles = keywordRoles || deckBuilderKeywordRoles(faces);
      has = keywordRoles.includes(role);
      fromKeywords++;
    }
    if (has) roles.push(role);
  }
  return { roles, fromKeywords };
}

// tagsFor / roleTagsFor: the optional lookups (bracket tags, roles), run
// only after the card lookup a build can't do without -- so a rate-limited
// Scryfall degrades them instead of failing the build. tagsFor may also be
// the tags themselves.
// opts.commanderNames: two names for a commander pair. `slug` is then the
// page to read: the pair's own, or (pairSource "first-commander") the first
// commander's when EDHREC has no page for the pair. Both commanders are
// looked up by name in the same Scryfall request as the candidates, both
// are left out of the candidates, and the answer carries both.
// ---- Themes ----
// Every EDHREC commander page carries tag_counts: the themes its decks are
// tagged with, most decks first ({ slug, value, count }). A theme's own
// page, checked on json.edhrec.com (Nov 2026) for five commanders, a pair
// and a Background pair, in every bracket:
//   commanders/<slug>/<bracket>/<theme>.json      -- "Core Infect"
//   average-decks/<slug>/<bracket>/<theme>.json
// (theme before bracket answers 403). Where no deck at that bracket has
// the theme, the page still answers 200 but with no card lists; then the
// all-brackets theme page is used instead:
//   commanders/<slug>/<theme>.json, average-decks/<slug>/<theme>.json
// and deck-builder.js applies the bracket's rules to it as always.
const DECK_BUILDER_THEME_LIMIT = 10;
// Themes from fewer decks than this make thin pages (2 decks still get one).
const DECK_BUILDER_THEME_MIN_DECKS = 5;
const DECK_BUILDER_THEME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// A page's tag_counts -> the themes to offer: most decks first, at least
// DECK_BUILDER_THEME_MIN_DECKS decks, at most DECK_BUILDER_THEME_LIMIT.
function deckBuilderThemes(tagCounts) {
  return (Array.isArray(tagCounts) ? tagCounts : [])
    .filter(t => t && typeof t.slug === "string" && DECK_BUILDER_THEME_RE.test(t.slug) && Number(t.count) >= DECK_BUILDER_THEME_MIN_DECKS)
    .sort((a, b) => Number(b.count) - Number(a.count))
    .slice(0, DECK_BUILDER_THEME_LIMIT)
    .map(t => ({ slug: t.slug, name: String(t.value || t.slug), count: Number(t.count) }));
}

// Whether an EDHREC page has any cards (an empty theme page has none).
function hasCardlists(page) {
  const lists = page?.container?.json_dict?.cardlists;
  return Array.isArray(lists) && lists.some(l => (l.cardviews || []).length);
}

// The commander page (and its average deck) for a bracket, or for a theme
// at that bracket -- falling back to the all-brackets theme page when that
// bracket has no decks with the theme. themeSource says which was used.
async function deckBuilderPages(slug, bracketSlug, theme) {
  if (!theme) {
    const [page, average] = await Promise.all([
      edhrecJson(`commanders/${slug}/${bracketSlug}.json`),
      edhrecJson(`average-decks/${slug}/${bracketSlug}.json`).catch(() => null),
    ]);
    return { page, average, themeSource: null };
  }
  let [page, average] = await Promise.all([
    edhrecJson(`commanders/${slug}/${bracketSlug}/${theme}.json`),
    edhrecJson(`average-decks/${slug}/${bracketSlug}/${theme}.json`).catch(() => null),
  ]);
  let themeSource = "bracket";
  if (!hasCardlists(page)) {
    [page, average] = await Promise.all([
      edhrecJson(`commanders/${slug}/${theme}.json`),
      edhrecJson(`average-decks/${slug}/${theme}.json`).catch(() => null),
    ]);
    themeSource = "all-brackets";
  } else if (!hasCardlists(average)) {
    average = await edhrecJson(`average-decks/${slug}/${theme}.json`).catch(() => null);
  }
  return { page, average, themeSource };
}

// opts.theme: an EDHREC theme slug (from the answer's `themes`) to build
// toward; see deckBuilderPages for which page that reads.
async function buildDeckBuilderCandidates(slug, bracket, tagsFor = null, roleTagsFor = async () => null, opts = {}) {
  const bracketSlug = DECK_BUILDER_BRACKET_SLUGS[bracket];
  const theme = opts.theme || null;
  const { page, average, themeSource } = await deckBuilderPages(slug, bracketSlug, theme);
  const dict = page?.container?.json_dict;
  if (!dict || !Array.isArray(dict.cardlists)) return null;

  // One entry per card, in the first list EDHREC files it under.
  const picks = new Map();
  for (const list of dict.cardlists) {
    for (const c of list.cardviews || []) {
      if (!c.id || picks.has(c.id)) continue;
      picks.set(c.id, {
        uid: c.id,
        name: c.name,
        list: list.header || "",
        synergy: typeof c.synergy === "number" ? Math.round(c.synergy * 100) : null,
        inclusion: c.potential_decks ? Math.round((c.num_decks / c.potential_decks) * 100) : null,
      });
    }
  }

  // The average deck: which cards it runs, and how many of each basic.
  const averageUids = new Set();
  const averageBasics = {};
  for (const list of average?.container?.json_dict?.cardlists || []) {
    for (const c of list.cardviews || []) {
      averageUids.add(c.id);
      const count = /^(\d+)\s/.exec(c.label || "");
      if (list.header === "Basics" && count) averageBasics[c.name] = Number(count[1]);
    }
  }

  const template = {};
  for (const key of DECK_BUILDER_TEMPLATE_KEYS) {
    template[key] = typeof page[key] === "number" ? page[key] : 0;
  }

  const pairNames = Array.isArray(opts.commanderNames) && opts.commanderNames.length === 2 ? opts.commanderNames : null;
  const commanderUid = pairNames ? null : dict.card?.id || null;
  const scry = await scryfallCollection([...picks.keys(), ...(commanderUid ? [commanderUid] : [])], pairNames || []);
  const cmdCards = pairNames
    ? pairNames.map(n => scry.byName.get(deckBuilderNameKey(n)) || null)
    : [commanderUid ? scry.get(commanderUid) : null];
  if (pairNames && cmdCards.some(c => !c)) return { reason: "unknown-commander", missing: pairNames.filter((n, i) => !cmdCards[i]) };
  const commanderOracles = new Set(cmdCards.map(c => c && c.oracle_id && c.oracle_id.toLowerCase()).filter(Boolean));
  const identityOf = c => (c?.color_identity || []).join("");
  const unionIdentity = "WUBRG".split("").filter(l => cmdCards.some(c => identityOf(c).includes(l))).join("");
  const tags = typeof tagsFor === "function" ? await tagsFor() : tagsFor;
  const roleInfo = await roleTagsFor(pairNames ? unionIdentity : (dict.card?.color_identity || []).join(""));
  const roleTags = roleInfo ? roleInfo.roles : null;
  const roleStats = { tagger: 0, keywords: 0 };
  const num = v => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

  const candidates = [];
  for (const p of picks.values()) {
    const c = scry.get(p.uid);
    const oracleId = c && (c.oracle_id || c.card_faces?.[0]?.oracle_id);
    if (!oracleId || p.uid === commanderUid || commanderOracles.has(oracleId.toLowerCase())) continue;
    if (c.legalities && c.legalities.commander !== "legal") continue;
    const typeLine = c.type_line || c.card_faces?.[0]?.type_line || "";
    const faces = c.card_faces && c.card_faces.length
      ? c.card_faces.map(f => ({ text: f.oracle_text || "", typeLine: f.type_line || "" }))
      : [{ text: c.oracle_text || "", typeLine }];
    const edhrecRank = num(c.edhrec_rank);
    const { roles, fromKeywords } = deckBuilderCardRoles(oracleId.toLowerCase(), edhrecRank, faces, roleTags);
    roleStats.keywords += fromKeywords;
    roleStats.tagger += Object.keys(DECK_BUILDER_ROLE_TAGS).length - fromKeywords;
    candidates.push({
      ...p,
      oracleId: oracleId.toLowerCase(),
      type: deckBuilderPrimaryType(typeLine),
      basic: /\bBasic\b/.test(typeLine) && /\bLand\b/.test(typeLine),
      cmc: num(c.cmc),
      gameChanger: !!c.game_changer,
      massLandDenial: tags ? tags.massLandDenial.has(oracleId.toLowerCase()) : null,
      extraTurn: tags ? tags.extraTurn.has(oracleId.toLowerCase()) : null,
      roles,
      edhrecRank,
      price: num(c.prices?.usd) ?? num(c.prices?.usd_foil) ?? num(c.prices?.usd_etched),
      inAverageDeck: averageUids.has(p.uid),
    });
  }

  const describe = (c, fallbackName) => ({
    name: c?.name || fallbackName || null,
    uid: c?.id || null,
    oracleId: c?.oracle_id ? c.oracle_id.toLowerCase() : null,
    cmc: num(c?.cmc),
    colorIdentity: identityOf(c) || (pairNames ? "" : (dict.card?.color_identity || []).join("")),
    artUrl: c?.image_uris?.art_crop || c?.card_faces?.[0]?.image_uris?.art_crop || null,
  });
  const commanders = pairNames
    ? cmdCards.map((c, i) => describe(c, pairNames[i]))
    : [describe(cmdCards[0], dict.card?.name)];
  const cmd = cmdCards[0];
  return {
    slug,
    bracket,
    // `commander` is the first, as before; `commanders` has one or both.
    commander: commanders[0],
    commanders,
    pairSource: pairNames ? (opts.pairSource || "pair") : null,
    edhrecUrl: theme
      ? `https://edhrec.com/commanders/${slug}/${themeSource === "bracket" ? `${bracketSlug}/` : ""}${theme}`
      : `https://edhrec.com/commanders/${slug}/${bracketSlug}`,
    // The commander's themes at this bracket (the theme picker), and the
    // one this answer is built toward, if any.
    themes: deckBuilderThemes(page.tag_counts),
    theme: theme ? { slug: theme, name: (deckBuilderThemes(page.tag_counts).find(t => t.slug === theme) || {}).name || null, source: themeSource } : null,
    template,
    averageBasics,
    tagsChecked: !!tags,
    // rolesFromTagger: all five roles' Tagger answers were in (used wherever
    // they cover a card); false means at least one role came wholly from
    // keyword rules this time, so the candidates aren't cached.
    // roleStats counts card-role answers by source.
    rolesFromTagger: !!(roleInfo && roleInfo.complete),
    roleStats,
    candidates,
    builtAt: new Date().toISOString(),
  };
}

// Never throws: a missing secret, a player with no trading-app account, or
// the trading app being down all come back as { connected: false, reason },
// and the builder then treats every card as one to get.
async function matchCollection(env, discordUserId, oracleIds) {
  if (!env.COLLECTION_BRIDGE_KEY) return { connected: false, reason: "bridge-off" };
  if (!discordUserId) return { connected: false, reason: "no-account" };
  try {
    const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/collection-match`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Collection-Bridge-Key": env.COLLECTION_BRIDGE_KEY },
      body: JSON.stringify({ discordId: String(discordUserId), oracleIds }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    console.error(`collection bridge failed: ${err.message}`);
    return { connected: false, reason: "unavailable" };
  }
}

async function handleDeckBuilderCandidates(env, ctx, session, url) {
  const bracket = Number(url.searchParams.get("bracket"));
  if (!DECK_BUILDER_BRACKET_SLUGS[bracket]) return jsonResponse({ error: "Pick a bracket from 1 to 5." }, 400);
  const commander = String(url.searchParams.get("commander") || "").trim().slice(0, 200);
  const commander2 = String(url.searchParams.get("commander2") || "").trim().slice(0, 200);
  const slug = edhrecSlug(commander);
  if (!slug) return jsonResponse({ error: "Which commander?" }, 400);
  const slug2 = commander2 ? edhrecSlug(commander2) : "";
  if (commander2 && (!slug2 || slug2 === slug)) return jsonResponse({ error: "Pick two different commanders." }, 400);
  // pairFallback=1: EDHREC has no page for the pair, and the player chose to
  // build from the first commander's own page anyway.
  const pairFallback = !!slug2 && url.searchParams.get("pairFallback") === "1";
  // theme=<EDHREC theme slug>: build toward that theme (deckBuilderPages).
  const theme = String(url.searchParams.get("theme") || "").trim().toLowerCase();
  if (theme && (theme.length > 60 || !DECK_BUILDER_THEME_RE.test(theme))) return jsonResponse({ error: "That isn't an EDHREC theme." }, 400);

  // A pair's page is named "<first>-<second>" in EDHREC's order, which the
  // page sends in (pairOrder in deck-builder.js); edhrecJson follows the
  // redirect if it's the other way round. The cache key holds both slugs,
  // sorted, so either order finds it; a fallback build has its own.
  const pageSlug = slug2 && !pairFallback ? `${slug}-${slug2}` : slug;
  const keySlug = slug2 ? [slug, slug2].sort().join("+") + (pairFallback ? "~first" : "") : slug;
  // No theme keeps the key it always had; a theme gets its own.
  const cacheKey = `deckbuilder:${DECK_BUILDER_CACHE_VERSION}:${keySlug}:${bracket}${theme ? `:theme=${theme}` : ""}`;
  let data = await kvGetJson(env, cacheKey, null);
  if (!data) {
    try {
      data = await buildDeckBuilderCandidates(pageSlug, bracket, () => deckBuilderTags(env, ctx),
        identity => deckBuilderRoleTags(env, ctx, identity),
        { ...(slug2 ? { commanderNames: [commander, commander2], pairSource: pairFallback ? "first-commander" : "pair" } : {}), theme: theme || null });
    } catch (err) {
      if (err.busy) return jsonResponse({ error: err.message, reason: "scryfall-busy" }, 503, { "Retry-After": "60" });
      return jsonResponse({ error: err.message }, 502);
    }
    if (!data) {
      const reason = theme ? "no-edhrec-theme" : slug2 && !pairFallback ? "no-edhrec-pair" : "no-edhrec";
      return jsonResponse({ slug: pageSlug, bracket, reason, commander, commander2: commander2 || null }, 200, { "Cache-Control": "no-store" });
    }
    if (data.reason) return jsonResponse({ ...data, bracket, commander, commander2 }, 200, { "Cache-Control": "no-store" });
    // Without the Tagger flags or roles, don't cache: the next build retries.
    if (data.tagsChecked && data.rolesFromTagger) {
      ctx.waitUntil(
        env.DECK_CACHE.put(cacheKey, JSON.stringify(data), { expirationTtl: DECK_BUILDER_CACHE_TTL_SECONDS })
          .catch(err => console.error(`deck builder cache write failed: ${err.message}`))
      );
    }
  }

  // Answers cached before themes existed (same key, up to a week old) get
  // their theme list from the commander page -- one EDHREC request, no
  // Scryfall -- rather than a new cache version rebuilding every commander.
  if (!Array.isArray(data.themes)) {
    const page = await edhrecJson(`commanders/${pageSlug}/${DECK_BUILDER_BRACKET_SLUGS[bracket]}.json`).catch(() => null);
    data = { ...data, themes: deckBuilderThemes(page && page.tag_counts), theme: null };
  }

  const collection = await matchCollection(env, session.discordUserId, data.candidates.map(c => c.oracleId));
  return jsonResponse({ ...data, collection }, 200, { "Cache-Control": "no-store" });
}

// ---------- POST /deck-builder/combos (Build a Deck's two-card combo check) ----------
// The browser sends the finished deck ({ commander, cards: [names] }) once
// it's built; this asks Commander Spellbook's find-my-combos which combos
// the list holds and answers with the two-card ones. Not cached: the list
// changes with every budget/toggle move, and it's one subrequest.
//
// Spellbook's API, read from its source (SpaceCowMedia/commander-spellbook-
// backend, spellbook/views/find_my_combos.py, Nov 2026): POST
// /find-my-combos with JSON { main: [{ card, quantity }], commanders:
// [{ card, quantity }] } -- card is a name. It answers camelCase (DRF's
// camel-case renderer), paginated: { next, previous, results: { identity,
// included: [variant], almostIncluded: [...], ... } }, a variant being
// { id, uses: [{ card: { name, oracleId }, quantity, mustBeCommander }],
// requires: [templates like "a sacrifice outlet"], produces: [{ feature:
// { name } }], bracketTag }. snake_case is accepted too in case the
// renderer ever changes. Spellbook's own manaValueNeeded is NOT passed on:
// it's the extra mana the combo needs once its pieces are out (0 for
// Sanguine Bond + Exquisite Blood), not what the cards cost, so it misleads
// the "early game" call. The page sums the cards' mana values from Scryfall
// (the candidates' cmc) instead.
//
// Never answers "no combos" unless Spellbook actually said so: anything
// unreachable or unrecognisable comes back { checked: false, reason }, and
// the page keeps the check "not checked".
const SPELLBOOK_API_BASE = "https://backend.commanderspellbook.com";
const SPELLBOOK_SITE_BASE = "https://commanderspellbook.com";
const DECK_BUILDER_COMBO_MAX_CARDS = 120;
const DECK_BUILDER_COMBO_TIMEOUT_MS = 15000;

// A Spellbook find-my-combos answer -> { checked, combos } with only the
// two-card combos in the deck: exactly two cards, one copy each, and no
// template ("requires") -- a combo that also needs "any sacrifice outlet"
// is a three-piece combo. Pure, so tests/deck-builder-combos.test.js can
// run it straight out of this file.
function parseSpellbookCombos(body) {
  const results = body && typeof body === "object" ? (body.results && typeof body.results === "object" ? body.results : body) : null;
  const included = results ? results.included : undefined;
  if (!Array.isArray(included)) return { checked: false, reason: "unexpected-response" };
  const combos = [];
  for (const v of included) {
    const uses = Array.isArray(v && v.uses) ? v.uses : [];
    const requires = Array.isArray(v && v.requires) ? v.requires : [];
    const pieces = uses.reduce((n, u) => n + (Number(u && u.quantity) || 1), 0);
    if (uses.length !== 2 || pieces !== 2 || requires.length) continue;
    const cards = uses.map(u => u && u.card && u.card.name).filter(n => typeof n === "string");
    if (cards.length !== 2) continue;
    combos.push({
      id: String(v.id),
      cards,
      produces: (Array.isArray(v.produces) ? v.produces : []).map(f => f && f.feature && f.feature.name).filter(Boolean),
      bracketTag: v.bracketTag ?? v.bracket_tag ?? null,
      // Since the December 2026 bracket update: the lowest bracket Spellbook
      // says allows this combo (or leaves it to the players to judge).
      bracket: Number.isInteger(v.bracket) ? v.bracket : null,
      url: `${SPELLBOOK_SITE_BASE}/combo/${encodeURIComponent(String(v.id))}/`,
    });
  }
  return { checked: true, combos };
}

// The two-card combos in a list, from Spellbook: { checked: true, combos } or
// { checked: false, reason }, never throwing. Build a Deck and the bracket
// check both use it. A list with a lot of combos comes in pages; a page that
// can't be read makes the whole answer unchecked, never a short one.
const SPELLBOOK_MAX_PAGES = 4;
async function fetchTwoCardCombos(commanders, cards) {
  const combos = [];
  let url = `${SPELLBOOK_API_BASE}/find-my-combos`;
  try {
    for (let page = 0; page < SPELLBOOK_MAX_PAGES; page++) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "User-Agent": DECK_BUILDER_USER_AGENT, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          main: cards.map(card => ({ card, quantity: 1 })),
          commanders: commanders.map(card => ({ card, quantity: 1 })),
        }),
        signal: AbortSignal.timeout(DECK_BUILDER_COMBO_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const answer = parseSpellbookCombos(body);
      if (!answer.checked) {
        console.error("Spellbook find-my-combos: unrecognised response shape");
        return answer;
      }
      combos.push(...answer.combos);
      if (typeof body.next !== "string" || !body.next.startsWith(`${SPELLBOOK_API_BASE}/`)) break;
      url = body.next;
    }
    return { checked: true, combos };
  } catch (err) {
    console.error(`Spellbook find-my-combos failed: ${err.message}`);
    return { checked: false, reason: "unavailable" };
  }
}

async function handleDeckBuilderCombos(request) {
  const body = await request.json().catch(() => null);
  const clean = v => (typeof v === "string" ? v.trim().slice(0, 200) : "");
  const commanders = (Array.isArray(body && body.commanders) ? body.commanders : [body && body.commander])
    .map(clean).filter(Boolean).slice(0, 2);
  const cards = Array.isArray(body && body.cards) ? [...new Set(body.cards.map(clean).filter(Boolean))] : null;
  if (!cards || !cards.length) return jsonResponse({ error: "Send the deck's card names." }, 400);
  if (cards.length > DECK_BUILDER_COMBO_MAX_CARDS) return jsonResponse({ error: `At most ${DECK_BUILDER_COMBO_MAX_CARDS} cards.` }, 400);

  const answer = await fetchTwoCardCombos(commanders, cards);
  return jsonResponse(answer, 200, { "Cache-Control": "no-store" });
}

// ---------- Bracket check ----------
// Reads a deck's Archidekt list (DECK_LIST_URL below) and works out the lowest bracket it fits under Wizards'
// December 14, 2026 rules:
//   no Game Changers in 1-2, up to 3 in 3, up to 6 in 4
//   no fast-mana Game Changers in 1-3, up to 3 in 4
//   no infinite two-card combos in 1-3 (the pod's reading of Wizards' rule)
// That's the deck's floor. Wherever a deck's bracket or power is read
// (computePlayersData, fetchTableDecks) a deck sitting lower is treated as
// being at its floor -- see applyBracketFloor. Nothing is written to
// decks.bracket or game_results, so taking the cards out undoes it at the
// next check.
//
// Mass land denial and more than one extra-turn card are only ever
// reported ("review"): both rules turn on how the card is used, and the
// card lists overreach (Price of Glory counts as land denial).
//
// Checked when a deck is picked for the pod, again before the spread is
// judged if that's old, on request (POST /decks/bracket-check), and by the
// hourly job. A list that can't be read keeps its last good result.
const ARCHIDEKT_API_BASE = "https://archidekt.com/api";
const BRACKET_CHECK_TIMEOUT_MS = 10000;
const BRACKET_CHECK_PICK_MAX_AGE_HOURS = 1;
const BRACKET_CHECK_TABLE_MAX_AGE_HOURS = 6;
const BRACKET_CHECK_TABLE_WAIT_MS = 9000;
const BRACKET_CHECK_JOB_MAX_AGE_HOURS = 20;
const BRACKET_CHECK_JOB_PER_RUN = 4;
const BRACKET_CHECK_MAX_URLS = 5;

// The list a deck is checked against: its playgroup.gg decklist link, or
// without one the Archidekt deck it's linked to in the Decks tab
// (deck_archidekt_links). Kept in its own table because decks.decklist_url
// is overwritten by every playgroup.gg sync. Use with DECK_LIST_FROM.
const DECK_LIST_URL = "COALESCE(d.decklist_url, l.decklist_url)";
const DECK_LIST_FROM = "decks d LEFT JOIN deck_archidekt_links l ON l.deck_id = d.id";
const NO_DECK_LIST = "This deck has no Archidekt link. Link it in the Decks tab, or add its decklist on playgroup.gg.";

// Wizards' "Permanent Fast Mana" Game Changers (Dec 14, 2026). Must match
// FAST_MANA in deck-builder.js.
const FAST_MANA = new Set([
  "ancient tomb", "chrome mox", "gaea's cradle", "gemstone caverns", "grim monolith", "lion's eye diamond",
  "mana vault", "mishra's workshop", "mox amber", "mox diamond", "mox opal", "serra's sanctum",
]);

function archidektDeckIdFromUrl(url) {
  const m = /^https?:\/\/(?:www\.)?archidekt\.com\/decks\/(\d{1,12})(?:[/?#]|$)/i.exec(String(url || ""));
  return m ? Number(m[1]) : null;
}

// Archidekt's public deck answer -> { commanders: [names], cards: [{ name,
// gameChanger, extraTurn, massLandDenial }] }, commanders included in cards.
// A card belongs to its first category: one that's out of the deck
// (Maybeboard) or the sideboard doesn't count.
function parseArchidektList(deck) {
  const categories = new Map((Array.isArray(deck && deck.categories) ? deck.categories : []).map(c => [c.name, c]));
  const commanders = [];
  const cards = [];
  for (const row of Array.isArray(deck && deck.cards) ? deck.cards : []) {
    const oracle = row && row.card && row.card.oracleCard;
    if (!oracle || typeof oracle.name !== "string" || row.deletedAt) continue;
    const first = (row.categories || [])[0];
    const category = categories.get(first);
    if (first === "Sideboard" || first === "Maybeboard" || (category && category.includedInDeck === false)) continue;
    if (first === "Commander" || (category && category.isPremier)) commanders.push(oracle.name);
    cards.push({
      name: oracle.name,
      gameChanger: !!oracle.gameChanger,
      extraTurn: !!oracle.extraTurns,
      massLandDenial: !!oracle.massLandDenial,
    });
  }
  return { commanders, cards };
}

// Whether a two-card combo moves a deck to bracket 4: only infinite ones,
// including those that need some setup. That's the pod's rule. Spellbook's
// own bracket isn't used: it puts Noctis + Vorpal Sword (11 mana, one player
// out) at 4. So a combo that wins outright without looping isn't caught.
function comboNeedsBracket4(combo) {
  return (combo.produces || []).some(p => /^(near-)?infinite/i.test(p));
}

function bracketFacts(cards, combos) {
  const names = list => [...new Set(list.map(c => c.name))];
  const review = [];
  const mld = names(cards.filter(c => c.massLandDenial));
  const turns = names(cards.filter(c => c.extraTurn));
  if (mld.length) review.push({ kind: "massLandDenial", cards: mld });
  if (turns.length > 1) review.push({ kind: "extraTurns", cards: turns });
  return {
    gameChangers: names(cards.filter(c => c.gameChanger)),
    fastMana: names(cards.filter(c => c.gameChanger && FAST_MANA.has(c.name.toLowerCase()))),
    combos: combos.filter(comboNeedsBracket4).slice(0, 10)
      .map(c => ({ cards: c.cards, produces: c.produces.slice(0, 2), url: c.url })),
    review,
  };
}

function bracketFloor(facts) {
  const gc = facts.gameChangers.length;
  const fast = facts.fastMana.length;
  if (gc > 6 || fast > 3) return 5;
  if (gc > 3 || fast > 0 || facts.combos.length) return 4;
  return gc > 0 ? 3 : 1;
}

// One list, read live -> { floor, facts } or { error }. Never throws, and
// never a floor from half an answer: without Spellbook it's an error.
async function readBracketCheck(url) {
  const id = archidektDeckIdFromUrl(url);
  if (!id) return { error: "Its decklist isn't on Archidekt, so it can't be read." };
  let list;
  try {
    const res = await fetch(`${ARCHIDEKT_API_BASE}/decks/${id}/`, {
      headers: { "User-Agent": DECK_BUILDER_USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(BRACKET_CHECK_TIMEOUT_MS),
    });
    if ([400, 401, 403, 404].includes(res.status)) return { error: "Its Archidekt list is private or gone." };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    list = parseArchidektList(await res.json());
  } catch (err) {
    console.error(`bracket check: Archidekt deck ${id} failed: ${err.message}`);
    return { error: "Archidekt didn't answer." };
  }
  if (!list.cards.length) return { error: "Its Archidekt list is empty." };
  const commanders = new Set(list.commanders);
  const main = [...new Set(list.cards.map(c => c.name))].filter(n => !commanders.has(n));
  const answer = await fetchTwoCardCombos([...commanders], main);
  if (!answer.checked) return { error: "Commander Spellbook didn't answer." };
  const facts = bracketFacts(list.cards, answer.combos);
  return { floor: bracketFloor(facts), facts };
}

async function storeBracketCheck(env, deckId, url, result) {
  if (result.error) {
    // Keep the last good result, unless it was for a different list.
    await env.DB.prepare(
      `INSERT INTO deck_bracket_checks (deck_id, decklist_url, attempted_at, error) VALUES (?1, ?2, datetime('now'), ?3)
       ON CONFLICT(deck_id) DO UPDATE SET
         floor = CASE WHEN decklist_url = ?2 THEN floor END,
         facts_json = CASE WHEN decklist_url = ?2 THEN facts_json END,
         checked_at = CASE WHEN decklist_url = ?2 THEN checked_at END,
         decklist_url = ?2, attempted_at = datetime('now'), error = ?3`
    ).bind(deckId, url, result.error).run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO deck_bracket_checks (deck_id, decklist_url, floor, facts_json, checked_at, attempted_at, error)
     VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'), NULL)
     ON CONFLICT(deck_id) DO UPDATE SET decklist_url = ?2, floor = ?3, facts_json = ?4,
       checked_at = datetime('now'), attempted_at = datetime('now'), error = NULL`
  ).bind(deckId, url, result.floor, JSON.stringify(result.facts)).run();
}

// deck id -> { url, tried, floor, facts, checkedAt, error } for every deck
// with a list; tried is false until it's first checked. Empty if the tables
// can't be read, so a problem here never takes down /players or the pod.
async function readBracketChecks(env) {
  const out = new Map();
  try {
    const { results } = await env.DB.prepare(
      `SELECT d.id AS deck_id, ${DECK_LIST_URL} AS url, c.attempted_at, c.floor, c.facts_json, c.checked_at, c.error
       FROM ${DECK_LIST_FROM}
       LEFT JOIN deck_bracket_checks c ON c.deck_id = d.id AND c.decklist_url = ${DECK_LIST_URL}
       WHERE ${DECK_LIST_URL} IS NOT NULL`
    ).all();
    for (const r of results) {
      let facts = null;
      try { facts = JSON.parse(r.facts_json); } catch { facts = null; }
      out.set(r.deck_id, { url: r.url, tried: !!r.attempted_at, floor: facts ? r.floor : null, facts, checkedAt: r.checked_at, error: r.error });
    }
  } catch (err) {
    console.error(`bracket checks read failed: ${err.message}`);
  }
  return out;
}

// A deck row (bracket_override, last_logged_bracket, computed_power) with
// its floor applied: one sitting below it reads as declared at the floor,
// so its power starts from there until a game is logged at that bracket --
// the same thing POST /decks/bracket does by hand. bracket_raised_from is
// the bracket it was at, or null when nothing changed.
function applyBracketFloor(d, check) {
  const at = d.bracket_override ?? d.last_logged_bracket ?? Math.floor(d.computed_power);
  const floor = check ? check.floor : null;
  if (!floor || at >= floor) return { ...d, bracket_raised_from: null };
  return { ...d, bracket_override: floor, bracket_raised_from: at };
}

// The flag for a deck whose stated bracket its own list rules out (a
// Bracket 2 with an infinite combo in it): { bracket, source }, or null.
// Only brackets someone stated count, not ones a game was logged at. Said
// even when the deck isn't raised, because the app's own declaration is
// already high enough: playgroup.gg and Archidekt still have it wrong.
function bracketListedTooLow(row, check) {
  const floor = check ? check.floor : null;
  if (!floor) return null;
  const declared = row.bracket_override ?? null;
  if (declared != null && declared < floor) return { bracket: declared, source: "app" };
  const pg = validBracket(row.playgroup_bracket);
  return pg && pg < floor ? { bracket: pg, source: "playgroup" } : null;
}

// What the app shows for a deck's check. status: "ok"; "failed" (the last
// try failed; floor and facts are the last good ones, if any); "waiting"
// (not tried yet); "no-list".
function bracketCheckView(check, url, raisedFrom) {
  const status = !url ? "no-list" : !check || check.tried === false ? "waiting" : check.error ? "failed" : "ok";
  return {
    status,
    error: (check && check.error) || null,
    checkedAt: (check && check.checkedAt) || null,
    floor: (check && check.floor) || null,
    raisedFrom: raisedFrom ?? null,
    ...((check && check.facts) || { gameChangers: [], fastMana: [], combos: [], review: [] }),
  };
}

// Checks the given decks (ids), or the longest-waiting active ones (ids
// null), whose last try is older than maxAgeHours. Returns how many.
async function refreshBracketChecks(env, ids, maxAgeHours, limit = 12) {
  const { results } = await env.DB.prepare(
    `SELECT d.id, ${DECK_LIST_URL} AS decklist_url FROM ${DECK_LIST_FROM}
     LEFT JOIN deck_bracket_checks c ON c.deck_id = d.id AND c.decklist_url = ${DECK_LIST_URL}
     WHERE ${DECK_LIST_URL} IS NOT NULL AND d.archived = 0
       AND (?1 IS NULL OR d.id IN (SELECT value FROM json_each(?1)))
       AND (c.attempted_at IS NULL OR c.attempted_at <= datetime('now', ?2))
     ORDER BY c.attempted_at ASC LIMIT ?3`
  ).bind(ids ? JSON.stringify(ids) : null, `-${maxAgeHours} hours`, limit).all();
  await Promise.all(results.map(async d => storeBracketCheck(env, d.id, d.decklist_url, await readBracketCheck(d.decklist_url))));
  return results.length;
}

// POST /decks/bracket-check
//   { deckId }    check one of the app's decks now, and store it
//   { urls: [] }  check lists that aren't in the app yet (Update the App's
//                 new decks); nothing stored. Answers { results: { url: view } }
async function handleBracketCheck(request, env) {
  const body = await request.json().catch(() => null);
  const noStore = { "Cache-Control": "no-store" };
  if (body && Number.isInteger(body.deckId)) {
    const deck = await env.DB.prepare(`SELECT d.id, ${DECK_LIST_URL} AS decklist_url FROM ${DECK_LIST_FROM} WHERE d.id = ?`).bind(body.deckId).first();
    if (!deck) return jsonResponse({ error: `Unknown deck: ${body.deckId}` }, 400);
    if (!deck.decklist_url) return jsonResponse({ error: NO_DECK_LIST }, 400);
    const result = await readBracketCheck(deck.decklist_url);
    await storeBracketCheck(env, deck.id, deck.decklist_url, result);
    if (result.error) return jsonResponse({ error: result.error }, 502);
    return jsonResponse({ ok: true, floor: result.floor }, 200, noStore);
  }
  const urls = Array.isArray(body && body.urls) ? [...new Set(body.urls.filter(u => typeof u === "string" && u.length <= 300))] : [];
  if (!urls.length || urls.length > BRACKET_CHECK_MAX_URLS) {
    return jsonResponse({ error: `Send a deckId, or 1 to ${BRACKET_CHECK_MAX_URLS} decklist urls.` }, 400);
  }
  const results = await Promise.all(urls.map(async url => {
    const r = await readBracketCheck(url);
    return [url, bracketCheckView({ floor: r.floor, facts: r.facts, error: r.error }, url, null)];
  }));
  return jsonResponse({ results: Object.fromEntries(results) }, 200, noStore);
}

// ---------- POST /deck-builder/collection-picks ("What are you looking for?") ----------
// The player asked for something -- "more card draw", "tokens" -- and this
// looks past EDHREC's list into their own Archidekt collection for it:
//   1. the request becomes Archidekt tags (deckBuilderSearchTags);
//   2. archidekt-trading-app's POST /api/internal/collection-search returns
//      the player's own cards in the commander's colours with those tags,
//      leaving out what the builder already has;
//   3. Cloudflare Workers AI (DECK_BUILDER_AI_MODEL, JSON mode) picks the
//      few that suit this commander, with a reason and the deck card each
//      would replace;
//   4. every pick is checked: it must be one of the cards the search
//      returned, its replacement one of the deck's cards, and Scryfall must
//      confirm it's Commander-legal and inside the colour identity. The
//      bracket's own rules are applied in the page, as for every card.
// When the AI can't answer (the free daily allocation used up, a timeout,
// an answer that doesn't fit the schema), the best tag matches come back
// instead, labelled source "tags", so the box still does something.
//
// Model: Llama 3.3 70B is on Workers AI's JSON-mode list and is the
// strongest model there (checked on developers.cloudflare.com, Nov 2026).
// At ~5k tokens in and ~600 out a call is ~260 neurons, so the free 10,000
// a day covers ~35-40 AI-assisted builds.
const DECK_BUILDER_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const COLLECTION_PICKS_MAX = 6;
const COLLECTION_PICKS_SHORTLIST = 60;
// Build a Deck's roles as Archidekt tags (Rhystic Study: "draw", "card
// advantage"; Cultivate: "ramp"; Wrath of God: oTags "sweeper"; Lightning
// Greaves: "protection" -- checked on archidekt.com/api/cards/v2).
const DECK_BUILDER_ROLE_ARCHIDEKT_TAGS = {
  ramp: ["ramp"],
  draw: ["draw", "card advantage"],
  removal: ["removal"],
  wipe: ["sweeper", "board wipe", "wrath"],
  protection: ["protection"],
};
// The shape of an Archidekt tag ("draw", "hand disruption",
// "reanimate-creature"); the trading app checks the same.
const DECK_BUILDER_TAG_RE = /^[a-z0-9][a-z0-9 +/'-]{0,39}$/;
// Words in a request that are never themselves a tag worth searching.
const DECK_BUILDER_REQUEST_STOPWORDS = new Set(("more less lots plenty some want need with without that this have from into focus cards card deck decks good great play make more much many really very also maybe like only just please under over dollars bucks cheap cheaper budget mostly own owned collection binder stuff things thing help helps every each other what which when where them they their there these those would could should about around little extra heavy light fewer most least lean on in of to the and for my me it is be can not no").split(" "));

// The tags to search the collection for: each role's Archidekt tags, plus
// any other plain word from the request ("tokens", "lifegain", "mill") as
// a tag of its own -- Archidekt tags are mostly such words, and one that
// matches nothing just finds nothing.
// aiTags: the tags the AI's reading of the request chose (POST
// /deck-builder/read-request); when there are some, they replace the plain
// words, which are mostly noise in a sentence ("opponents", "turns").
function deckBuilderSearchTags(roles, requestText, aiTags = []) {
  const tags = [];
  for (const role of roles || []) for (const t of DECK_BUILDER_ROLE_ARCHIDEKT_TAGS[role] || []) tags.push(t);
  const chosen = (Array.isArray(aiTags) ? aiTags : []).map(t => String(t || "").trim().toLowerCase()).filter(t => DECK_BUILDER_TAG_RE.test(t));
  if (chosen.length) return [...new Set([...tags, ...chosen])].slice(0, 20);
  const roleWords = new Set(["ramp", "draw", "removal", "wipe", "wipes", "board", "protection", "interaction", "sweepers", "wraths", "rocks", "dorks", "advantage", "answers", "hexproof", "indestructible", "acceleration"]);
  for (const w of String(requestText || "").toLowerCase().match(/[a-z][a-z'-]{3,}/g) || []) {
    if (DECK_BUILDER_REQUEST_STOPWORDS.has(w) || roleWords.has(w)) continue;
    tags.push(w);
    // "tokens" is tagged "token" on some cards and "tokens" on others.
    if (w.endsWith("s") && w.length > 4) tags.push(w.slice(0, -1));
  }
  return [...new Set(tags)].slice(0, 20);
}

// The messages for the AI: who the deck is for, what was asked, the deck as
// it stands, and the shortlist to choose from -- names it must copy exactly.
function deckBuilderPicksPrompt({ commanders, bracket, requestText, deck, shortlist, max }) {
  const deckLines = deck.map(c => `${c.name}${c.roles && c.roles.length ? ` [${c.roles.join(", ")}]` : ""}`).join("\n");
  const ownedLines = shortlist.map(c => `${c.name} | ${c.typeLine || "?"} | mv ${c.cmc ?? "?"} | tags: ${(c.tags || []).slice(0, 6).join(", ")} | ${c.text || ""}`).join("\n");
  return [
    {
      role: "system",
      content: `You help build Magic: The Gathering Commander decks. The player owns the cards under OWNED. Choose at most ${max} of them that best serve what the player asked for, in a deck for this commander at this bracket. Prefer cards that work with the commander's plan. For each pick give: "name" copied exactly from OWNED, "why" in under 20 words, and "replace" copied exactly from DECK -- the weakest deck card it should replace, ideally one doing a similar job -- or "" if none fits. Only choose from OWNED. If nothing in OWNED suits the request, return an empty list.`,
    },
    {
      role: "user",
      content: `Commander: ${commanders.join(" + ")}\nBracket: ${bracket}\nThe player asked: ${requestText}\n\nDECK (current picks):\n${deckLines}\n\nOWNED (choose from these):\n${ownedLines}`,
    },
  ];
}

const DECK_BUILDER_PICKS_SCHEMA = {
  type: "object",
  properties: {
    picks: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, why: { type: "string" }, replace: { type: "string" } },
        required: ["name", "why"],
      },
    },
  },
  required: ["picks"],
};

// The AI's answer -> picks we can trust: names that are really on the
// shortlist (case-insensitive), each once, at most `max`; a replacement only
// if it's really in the deck. Workers AI's JSON mode returns the object on
// `response`, but a string is parsed too. null means the answer couldn't be
// read at all (the caller falls back to tag matches); [] means the AI read
// the list and found nothing that suits.
function deckBuilderValidatePicks(answer, shortlist, deck, max = COLLECTION_PICKS_MAX) {
  let body = answer && typeof answer === "object" && "response" in answer ? answer.response : answer;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { return null; }
  }
  if (!body || !Array.isArray(body.picks)) return null;
  const list = body.picks;
  const byName = new Map(shortlist.map(c => [String(c.name).toLowerCase(), c]));
  const deckByName = new Map(deck.map(c => [String(c.name).toLowerCase(), c]));
  const out = [];
  const seen = new Set();
  const replaced = new Set();
  for (const p of list) {
    const card = p && byName.get(String(p.name || "").trim().toLowerCase());
    if (!card || seen.has(card.oracleId)) continue;
    seen.add(card.oracleId);
    const rep = deckByName.get(String(p.replace || "").trim().toLowerCase());
    const replace = rep && !replaced.has(rep.oracleId) ? { oracleId: rep.oracleId, name: rep.name } : null;
    if (replace) replaced.add(replace.oracleId);
    out.push({ ...card, why: String(p.why || "").trim().slice(0, 160), replace });
    if (out.length >= max) break;
  }
  return out;
}

// Without the AI: the cards that matched the most tags, best EDHREC rank
// first (the trading app's own order), each with the tags it matched.
function deckBuilderFallbackPicks(shortlist, max = COLLECTION_PICKS_MAX) {
  return shortlist.slice(0, max).map(c => ({
    ...c,
    why: `Archidekt tags it ${(c.matched || []).slice(0, 3).join(", ") || "as a match"}.`,
    replace: null,
  }));
}

// ---------- POST /deck-builder/read-request ----------
// The request box in the player's own words, read by Cloudflare Workers AI
// into the settings Build a Deck already has (deck-builder.js
// readingToRequest): role changes, a budget, how much owning a card and
// its price matter, synergy or staples, one of the commander's EDHREC
// themes -- plus Archidekt tags to search the player's collection with for
// anything else they asked for ("make my opponents discard" -> "discard",
// "hand disruption"), and short notes saying what it took from the request.
// The page lays its plain rules' reading (parseDeckRequest) over this one,
// so whatever those rules are sure of stays as they read it.
// A reading is a small call (~1k tokens, ~40 neurons) and is kept in KV per
// request + commanders + bracket + themes, so asking again is free.
const DECK_BUILDER_READ_CACHE_PREFIX = "deckbuilder:read:v1:";
const DECK_BUILDER_READ_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const DECK_BUILDER_READ_ROLES = ["ramp", "draw", "removal", "wipe", "protection"];

const DECK_BUILDER_READING_SCHEMA = {
  type: "object",
  properties: {
    roles: {
      type: "array",
      items: {
        type: "object",
        properties: {
          role: { type: "string", enum: DECK_BUILDER_READ_ROLES },
          change: { type: "string", enum: ["more", "lots", "less", "none", "exactly"] },
          count: { type: "integer" },
        },
        required: ["role", "change"],
      },
    },
    budget: { type: "integer" },
    ownership: { type: "string", enum: ["", "prefer", "only", "ignore"] },
    price: { type: "string", enum: ["", "cheaper", "any"] },
    style: { type: "string", enum: ["", "synergy", "staples"] },
    theme: { type: "string" },
    searchTags: { type: "array", items: { type: "string" } },
    notes: { type: "array", items: { type: "string" } },
  },
  required: ["roles", "searchTags", "notes"],
};

// Tag names checked on archidekt.com/api/cards/v2 (Nov 2026), so the AI
// searches with words Archidekt really uses.
const DECK_BUILDER_TAG_EXAMPLES = "draw, card advantage, ramp, mana dork, removal, spot removal, counterspell, sweeper, protection, tutor, discard, hand disruption, lifegain, drain life, death trigger, sacrifice outlet, reanimate, recursion, mill, mill-self, flicker, burn, multiple bodies, repeatable token generator, token doubler, counter increaser, counters matter, landfall, lands matter, overrun, tax, theft";

function deckBuilderReadingPrompt({ requestText, commanders, bracket, themes }) {
  const themeLines = themes.length ? themes.map(t => `${t.slug} = ${t.name}`).join("\n") : "(none known)";
  return [
    {
      role: "system",
      content: [
        "You read what a Magic: The Gathering player wants from a Commander deck that will be built for them, and turn it into settings. Only set what the player actually asked for; leave everything else empty.",
        `roles: changes to how many cards fill a role. role is one of ${DECK_BUILDER_READ_ROLES.join(", ")} (wipe = board wipes; protection = keeping their own creatures or commander safe). change is "more", "lots" (a lot more), "less", "none", or "exactly" with count.`,
        "budget: a total spend in US dollars, or 0. ownership: \"prefer\" to favour cards they own, \"only\" for only cards they own, \"ignore\" if owning doesn't matter, else \"\". price: \"cheaper\" for cheaper cards, \"any\" if price doesn't matter, else \"\". style: \"synergy\" for cards that work with the commander, \"staples\" for popular proven cards, else \"\".",
        "theme: the slug of one THEME below if the player asked for that strategy, else \"\".",
        `searchTags: up to 8 lowercase Archidekt card tags that would find the cards the player asked for in their collection, including what a role covers. Archidekt tags look like: ${DECK_BUILDER_TAG_EXAMPLES}.`,
        "notes: up to 3 short phrases (under 10 words each) saying what you understood that isn't covered by the settings above, e.g. \"Cards that make opponents discard\".",
      ].join("\n"),
    },
    {
      role: "user",
      content: `Commander: ${commanders.join(" + ")}\nBracket: ${bracket}\nTHEMES:\n${themeLines}\n\nThe player wrote: ${requestText}`,
    },
  ];
}

// The AI's answer -> a reading the page can apply, or null when it can't be
// read. Only known roles and changes, a theme that's really one of the
// commander's, tags in Archidekt's shape; everything bounded.
function deckBuilderValidateReading(answer, themes) {
  let body = answer && typeof answer === "object" && "response" in answer ? answer.response : answer;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { return null; }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const pickEnum = (v, allowed) => (allowed.includes(v) ? v : "");
  const roles = [];
  for (const r of Array.isArray(body.roles) ? body.roles : []) {
    if (!r || !DECK_BUILDER_READ_ROLES.includes(r.role) || roles.some(x => x.role === r.role)) continue;
    const change = pickEnum(r.change, ["more", "lots", "less", "none", "exactly"]);
    const count = Number.isInteger(r.count) && r.count >= 0 ? Math.min(30, r.count) : null;
    if (!change || (change === "exactly" && count == null)) continue;
    roles.push(change === "exactly" ? { role: r.role, change, count } : { role: r.role, change });
  }
  const budget = Number.isFinite(Number(body.budget)) && Number(body.budget) >= 1 ? Math.min(10000, Math.round(Number(body.budget))) : 0;
  const theme = themes.some(t => t.slug === body.theme) ? body.theme : "";
  const searchTags = [...new Set((Array.isArray(body.searchTags) ? body.searchTags : [])
    .map(t => String(t || "").trim().toLowerCase()).filter(t => DECK_BUILDER_TAG_RE.test(t)))].slice(0, 8);
  const notes = (Array.isArray(body.notes) ? body.notes : [])
    .map(n => String(n || "").replace(/\s+/g, " ").trim().slice(0, 80)).filter(Boolean).slice(0, 3);
  return {
    roles,
    budget,
    ownership: pickEnum(body.ownership, ["prefer", "only", "ignore"]),
    price: pickEnum(body.price, ["cheaper", "any"]),
    style: pickEnum(body.style, ["synergy", "staples"]),
    theme,
    searchTags,
    notes,
  };
}

async function handleDeckBuilderReadRequest(request, env, ctx) {
  const body = await request.json().catch(() => null);
  const clean = (v, n = 200) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const requestText = clean(body && body.request, 300);
  const commanders = (Array.isArray(body && body.commanders) ? body.commanders : []).map(v => clean(v)).filter(Boolean).slice(0, 2);
  const bracket = Number(body && body.bracket);
  const themes = (Array.isArray(body && body.themes) ? body.themes : [])
    .filter(t => t && typeof t.slug === "string" && /^[a-z0-9-]{1,60}$/.test(t.slug))
    .map(t => ({ slug: t.slug, name: clean(t.name, 60) || t.slug }))
    .slice(0, 40);
  if (!requestText || !commanders.length || !DECK_BUILDER_BRACKET_SLUGS[bracket]) {
    return jsonResponse({ error: "Send the request, the commander(s) and the bracket." }, 400);
  }
  const noStore = { "Cache-Control": "no-store" };
  if (!env.AI) return jsonResponse({ read: false, reason: "ai-off" }, 200, noStore);

  const keyText = JSON.stringify([requestText.toLowerCase(), commanders, bracket, themes.map(t => t.slug)]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyText));
  const cacheKey = DECK_BUILDER_READ_CACHE_PREFIX + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  const cached = await kvGetJson(env, cacheKey, null).catch(() => null);
  if (cached && cached.reading) return jsonResponse({ read: true, cached: true, model: DECK_BUILDER_AI_MODEL, reading: cached.reading }, 200, noStore);

  let reading = null;
  try {
    const answer = await env.AI.run(DECK_BUILDER_AI_MODEL, {
      messages: deckBuilderReadingPrompt({ requestText, commanders, bracket, themes }),
      response_format: { type: "json_schema", json_schema: DECK_BUILDER_READING_SCHEMA },
      max_tokens: 400,
    });
    reading = deckBuilderValidateReading(answer, themes);
    if (!reading) console.error("Workers AI reading: answer didn't fit the schema");
  } catch (err) {
    console.error(`Workers AI reading failed: ${err.message}`);
    return jsonResponse({ read: false, reason: "ai-failed" }, 200, noStore);
  }
  if (!reading) return jsonResponse({ read: false, reason: "unreadable" }, 200, noStore);
  ctx.waitUntil(env.DECK_CACHE.put(cacheKey, JSON.stringify({ reading }), { expirationTtl: DECK_BUILDER_READ_CACHE_TTL_SECONDS }).catch(() => {}));
  return jsonResponse({ read: true, cached: false, model: DECK_BUILDER_AI_MODEL, reading }, 200, noStore);
}

// Scryfall's word on cards from the player's own collection (collection
// picks, binder gems): one /cards/collection call for up to 75 oracle ids.
// Keeps only cards that are Commander-legal and inside `identity` today,
// with the facts the builder needs: print id, name, type, mana value, price,
// Game Changer, mass land denial / extra turn (the Tagger lists), and the
// roles its rules text reads as. Returns Map(oracle id -> facts); empty if
// Scryfall can't be reached, so nothing unchecked is ever offered.
async function deckBuilderCheckOwnedCards(env, ctx, oracleIds, identity, label = "cards") {
  const out = new Map();
  const ids = [...new Set(oracleIds)].slice(0, 75);
  if (!ids.length) return out;
  let scry = null;
  try {
    const res = await scryfallFetch(`${SCRYFALL_API_BASE}/cards/collection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: ids.map(id => ({ oracle_id: id })) }),
    }, { essential: true });
    if (res.ok) scry = await res.json();
  } catch (err) {
    console.error(`Scryfall lookup for ${label} failed: ${err.message}`);
  }
  const tagsSets = await deckBuilderTags(env, ctx);
  const num = v => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  for (const c of (scry && scry.data) || []) {
    const oracleId = String(c.oracle_id || c.card_faces?.[0]?.oracle_id || "").toLowerCase();
    if (!oracleId || !ids.includes(oracleId)) continue;
    if (c.legalities && c.legalities.commander !== "legal") continue;
    if ((c.color_identity || []).some(l => !identity.includes(l))) continue;
    const typeLine = c.type_line || c.card_faces?.[0]?.type_line || "";
    const faces = c.card_faces && c.card_faces.length
      ? c.card_faces.map(f => ({ text: f.oracle_text || "", typeLine: f.type_line || "" }))
      : [{ text: c.oracle_text || "", typeLine }];
    out.set(oracleId, {
      oracleId,
      uid: c.id,
      name: c.name,
      type: deckBuilderPrimaryType(typeLine),
      cmc: num(c.cmc),
      price: num(c.prices?.usd) ?? num(c.prices?.usd_foil) ?? num(c.prices?.usd_etched),
      gameChanger: !!c.game_changer,
      massLandDenial: tagsSets ? tagsSets.massLandDenial.has(oracleId) : null,
      extraTurn: tagsSets ? tagsSets.extraTurn.has(oracleId) : null,
      roles: deckBuilderKeywordRoles(faces),
    });
  }
  return out;
}

async function handleDeckBuilderCollectionPicks(request, env, ctx, session) {
  const body = await request.json().catch(() => null);
  const clean = (v, n = 200) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const requestText = clean(body && body.request, 300);
  const commanders = (Array.isArray(body && body.commanders) ? body.commanders : []).map(v => clean(v)).filter(Boolean).slice(0, 2);
  const identity = String((body && body.colorIdentity) || "").toUpperCase();
  const bracket = Number(body && body.bracket);
  const roles = (Array.isArray(body && body.roles) ? body.roles : []).filter(r => r in DECK_BUILDER_ROLE_ARCHIDEKT_TAGS);
  const uidOk = v => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);
  const deck = (Array.isArray(body && body.deck) ? body.deck : []).slice(0, 100)
    .filter(c => c && uidOk(c.oracleId) && clean(c.name))
    .map(c => ({ oracleId: c.oracleId.toLowerCase(), name: clean(c.name), roles: (Array.isArray(c.roles) ? c.roles : []).filter(r => r in DECK_BUILDER_ROLE_ARCHIDEKT_TAGS) }));
  const exclude = (Array.isArray(body && body.exclude) ? body.exclude : []).filter(uidOk).slice(0, 1000);
  const aiTags = (Array.isArray(body && body.tags) ? body.tags : []).slice(0, 12);
  if (!requestText || !commanders.length || !/^[WUBRG]{0,5}$/.test(identity) || !DECK_BUILDER_BRACKET_SLUGS[bracket]) {
    return jsonResponse({ error: "Send the request, the commander(s), their colour identity and the bracket." }, 400);
  }
  const tags = deckBuilderSearchTags(roles, requestText, aiTags);
  if (!tags.length) return jsonResponse({ checked: false, reason: "nothing-to-search" }, 200, { "Cache-Control": "no-store" });
  if (!env.COLLECTION_BRIDGE_KEY) return jsonResponse({ checked: false, reason: "bridge-off" }, 200, { "Cache-Control": "no-store" });

  // 2. The player's own matching cards.
  let found;
  try {
    const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/collection-search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Collection-Bridge-Key": env.COLLECTION_BRIDGE_KEY },
      body: JSON.stringify({
        discordId: String(session.discordUserId || ""),
        colorIdentity: identity,
        tags,
        exclude: [...new Set([...exclude, ...deck.map(c => c.oracleId)])],
        limit: COLLECTION_PICKS_SHORTLIST,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    found = await res.json();
  } catch (err) {
    console.error(`collection search failed: ${err.message}`);
    return jsonResponse({ checked: false, reason: "unavailable", searched: tags }, 200, { "Cache-Control": "no-store" });
  }
  if (!found || found.connected === false) return jsonResponse({ checked: false, reason: (found && found.reason) || "no-account", searched: tags }, 200, { "Cache-Control": "no-store" });
  const shortlist = (found.cards || []).filter(c => c && uidOk(c.oracleId) && c.name).slice(0, COLLECTION_PICKS_SHORTLIST);
  if (!shortlist.length) return jsonResponse({ checked: true, source: "tags", searched: tags, picks: [] }, 200, { "Cache-Control": "no-store" });

  // 3. The AI's picks, or the best tag matches without it.
  let picks = [];
  let source = "tags";
  if (env.AI) {
    try {
      const answer = await env.AI.run(DECK_BUILDER_AI_MODEL, {
        messages: deckBuilderPicksPrompt({ commanders, bracket, requestText, deck, shortlist, max: COLLECTION_PICKS_MAX }),
        response_format: { type: "json_schema", json_schema: DECK_BUILDER_PICKS_SCHEMA },
        max_tokens: 900,
      });
      const valid = deckBuilderValidatePicks(answer, shortlist, deck);
      if (valid) {
        picks = valid;
        source = "ai";
      } else {
        console.error("Workers AI picks: answer didn't fit the schema");
      }
    } catch (err) {
      console.error(`Workers AI picks failed: ${err.message}`);
    }
  }
  if (source !== "ai") picks = deckBuilderFallbackPicks(shortlist);

  // 4. Scryfall's word on each pick: legal, in colours, and its card facts
  // (type, mana value, price, Game Changer, roles) for the builder.
  if (picks.length) {
    const facts = await deckBuilderCheckOwnedCards(env, ctx, picks.map(p => p.oracleId), identity, "picks");
    picks = picks.flatMap(p => {
      const f = facts.get(p.oracleId);
      if (!f) return [];
      const roles = new Set(f.roles);
      for (const [role, roleTags] of Object.entries(DECK_BUILDER_ROLE_ARCHIDEKT_TAGS)) {
        if ((p.matched || []).some(t => roleTags.includes(t))) roles.add(role);
      }
      return [{
        ...f,
        roles: [...roles],
        why: p.why,
        replace: p.replace,
        qty: p.qty ?? null,
        decks: Array.isArray(p.decks) ? p.decks : [],
        matched: p.matched || [],
      }];
    });
  }
  return jsonResponse({ checked: true, source, model: source === "ai" ? DECK_BUILDER_AI_MODEL : null, searched: tags, picks }, 200, { "Cache-Control": "no-store" });
}

// ---------- POST /deck-builder/gems ("From your binder") ----------
// The player's own cards that fit the commander but that EDHREC's list
// doesn't suggest: archidekt-trading-app's POST
// /api/internal/collection-gems (owned, Commander-legal, inside the colour
// identity, not a basic, not in `exclude`, best EDHREC rank first), each
// then re-checked with Scryfall (deckBuilderCheckOwnedCards), since the
// trading app's facts are as of the player's last sync. Its own request,
// after GET /deck-builder/candidates: those answers are cached per
// commander and bracket, these are per player and never cached, and the
// candidates route already spends most of its subrequest budget on a cold
// build. Always for the signed-in player (session.discordUserId).
const DECK_BUILDER_GEMS_MAX = 40;

async function handleDeckBuilderGems(request, env, ctx, session) {
  const body = await request.json().catch(() => null);
  const identity = String((body && body.colorIdentity) || "").toUpperCase();
  const uidOk = v => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const exclude = [...new Set((Array.isArray(body && body.exclude) ? body.exclude : []).filter(uidOk).map(v => v.toLowerCase()))].slice(0, 2000);
  if (!/^[WUBRG]{0,5}$/.test(identity)) return jsonResponse({ error: "Send the colour identity." }, 400);
  const noStore = { "Cache-Control": "no-store" };
  if (!env.COLLECTION_BRIDGE_KEY) return jsonResponse({ checked: false, reason: "bridge-off" }, 200, noStore);

  let found;
  try {
    const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/collection-gems`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Collection-Bridge-Key": env.COLLECTION_BRIDGE_KEY },
      body: JSON.stringify({ discordId: String(session.discordUserId || ""), colorIdentity: identity, excludeOracleIds: exclude, limit: DECK_BUILDER_GEMS_MAX }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    found = await res.json();
  } catch (err) {
    console.error(`collection gems lookup failed: ${err.message}`);
    return jsonResponse({ checked: false, reason: "unavailable" }, 200, noStore);
  }
  if (!found || found.connected === false) return jsonResponse({ checked: false, reason: (found && found.reason) || "no-account" }, 200, noStore);
  const owned = (found.cards || []).filter(c => c && uidOk(c.oracleId) && c.name).slice(0, DECK_BUILDER_GEMS_MAX);
  if (!owned.length) return jsonResponse({ checked: true, gems: [] }, 200, noStore);

  const facts = await deckBuilderCheckOwnedCards(env, ctx, owned.map(c => c.oracleId.toLowerCase()), identity, "gems");
  if (!facts.size) return jsonResponse({ checked: false, reason: "unchecked" }, 200, noStore);
  const gems = owned.flatMap(c => {
    const f = facts.get(c.oracleId.toLowerCase());
    if (!f) return [];
    return [{
      ...f,
      // The Tagger lists decide mass land denial / extra turns; Archidekt's
      // own flags only stand in when those lists couldn't be read.
      massLandDenial: f.massLandDenial ?? !!c.massLandDenial,
      extraTurn: f.extraTurn ?? !!c.extraTurns,
      edhrecRank: Number.isFinite(Number(c.edhrecRank)) ? Number(c.edhrecRank) : null,
      qty: Math.max(1, Number(c.qty) || 1),
      decks: Array.isArray(c.decks) ? c.decks.map(String).slice(0, 10) : [],
    }];
  });
  return jsonResponse({ checked: true, gems }, 200, noStore);
}

// ---------- POST /deck-builder/owners ----------
// The cards a Build a Deck player would have to get (status "missing" in
// deck-builder.js) -> who else in the circle owns each one and would part
// with it, from archidekt-trading-app's POST /api/internal/card-owners. That
// route applies the trading app's own lock rules (locked cards, locked decks
// without a spare) and answers Discord usernames and an up-for-trade flag
// only. Always for the signed-in player (session.discordUserId), whose own
// copies it leaves out. Not cached: who owns what changes with every sync.
const DECK_BUILDER_OWNERS_MAX = 100;

async function handleDeckBuilderOwners(request, env, session) {
  const body = await request.json().catch(() => null);
  const uidOk = v => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const oracleIds = [...new Set((Array.isArray(body && body.oracleIds) ? body.oracleIds : []).filter(uidOk).map(v => v.toLowerCase()))];
  const noStore = { "Cache-Control": "no-store" };
  if (!oracleIds.length) return jsonResponse({ checked: true, owners: {} }, 200, noStore);
  if (oracleIds.length > DECK_BUILDER_OWNERS_MAX) {
    return jsonResponse({ error: `At most ${DECK_BUILDER_OWNERS_MAX} cards.` }, 400);
  }
  if (!env.COLLECTION_BRIDGE_KEY) return jsonResponse({ checked: false, reason: "bridge-off" }, 200, noStore);
  let answer;
  try {
    const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/card-owners`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Collection-Bridge-Key": env.COLLECTION_BRIDGE_KEY },
      body: JSON.stringify({ discordId: String(session.discordUserId || ""), oracleIds }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    answer = await res.json();
  } catch (err) {
    console.error(`card owners lookup failed: ${err.message}`);
    return jsonResponse({ checked: false, reason: "unavailable" }, 200, noStore);
  }
  if (!answer || answer.connected === false) {
    return jsonResponse({ checked: false, reason: (answer && answer.reason) || "no-account" }, 200, noStore);
  }
  // Only the asked-for cards, and only a name and the flag for each owner.
  const owners = {};
  for (const id of oracleIds) {
    const list = (answer.owners && answer.owners[id]) || [];
    const clean = (Array.isArray(list) ? list : [])
      .filter(o => o && typeof o.name === "string" && o.name.trim())
      .map(o => ({ name: o.name.trim().slice(0, 64), upForTrade: !!o.upForTrade }))
      .slice(0, 20);
    if (clean.length) owners[id] = clean;
  }
  return jsonResponse({ checked: true, owners }, 200, noStore);
}

// ---------- My Decks: GET /my-decks, POST /my-decks/link, GET /my-decks/cards ----------
// ---------- and Archidekt writes: POST /archidekt/card-ids, POST /archidekt/decks ----------
// My Decks is the signed-in player's own pod decks with this season's
// record (playerDeckRecords), each linked once to one of their Archidekt
// decks, and an Upgrade that runs Build a Deck's engine against the deck
// they already have (planUpgrade in deck-builder.js). It replaced the
// archidekt-trading-app's Home "Your pod decks" / Upgrade picks.
//
// Everything Archidekt goes through that app's deck bridge (POST
// /api/internal/archidekt-*, DECK_BRIDGE_KEY in X-Deck-Bridge-Key): only it
// holds the players' Archidekt sessions. Always for session.discordUserId,
// never an id from the browser. The one write is creating a NEW deck; no
// route here edits or deletes a deck that exists.
const DECK_BRIDGE_TIMEOUT_MS = 20000;
const MY_DECK_MAX_CARDS = 150;

// One call to the deck bridge -> its JSON, or { connected: false, reason }
// when it can't be reached (never throws).
async function deckBridge(env, session, path, body = {}) {
  if (!env.DECK_BRIDGE_KEY) return { connected: false, reason: "bridge-off" };
  if (!session || !session.discordUserId) return { connected: false, reason: "no-account" };
  try {
    const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Deck-Bridge-Key": env.DECK_BRIDGE_KEY },
      body: JSON.stringify({ ...body, discordId: String(session.discordUserId) }),
      signal: AbortSignal.timeout(DECK_BRIDGE_TIMEOUT_MS),
    });
    const answer = await res.json().catch(() => null);
    if (!res.ok) return { error: (answer && answer.error) || `The trading app answered HTTP ${res.status}.`, status: res.status };
    return answer || { connected: false, reason: "unavailable" };
  } catch (err) {
    console.error(`deck bridge ${path} failed: ${err.message}`);
    return { connected: false, reason: "unavailable" };
  }
}

async function handleMyDecks(env, session) {
  const noStore = { "Cache-Control": "no-store" };
  if (!session.playerId) return jsonResponse({ decks: [], archidekt: { connected: false, reason: "no-player" } }, 200, noStore);
  const [decks, archidekt, snapshots] = await Promise.all([
    playerDeckRecords(env, session.playerId),
    deckBridge(env, session, "archidekt-decks"),
    deckSnapshotSummaries(env, session.playerId),
  ]);
  const links = (archidekt && archidekt.links) || {};
  const archidektDecks = Array.isArray(archidekt && archidekt.decks) ? archidekt.decks : [];
  const updatedAtOf = new Map(archidektDecks.map(d => [Number(d.id), d.updatedAt || null]));
  return jsonResponse({
    decks: decks.map(d => {
      const archidektDeckId = links[d.podDeckId] ? links[d.podDeckId].archidektDeckId : null;
      const snap = archidektDeckId ? snapshots.get(Number(archidektDeckId)) : null;
      return {
        ...d,
        archidektDeckId,
        commanderUid: links[d.podDeckId] ? links[d.podDeckId].commanderUid : null,
        // The stored copy, if there is one: when it was read, whether
        // Archidekt has changed the deck since (deckSnapshotStale), and its
        // commanders, so the page can ask EDHREC before the deck arrives.
        snapshot: snap ? {
          fetchedAt: snap.fetchedAt,
          stale: deckSnapshotStale(snap, updatedAtOf.get(Number(archidektDeckId))),
          commanders: snap.commanders,
        } : null,
        archidektUpdatedAt: archidektDeckId ? updatedAtOf.get(Number(archidektDeckId)) || null : null,
      };
    }),
    archidekt: {
      connected: !!(archidekt && archidekt.connected),
      reason: archidekt && archidekt.connected ? null : (archidekt && (archidekt.reason || (archidekt.error ? "unavailable" : null))) || "unavailable",
      username: (archidekt && archidekt.archidektUsername) || null,
      decks: Array.isArray(archidekt && archidekt.decks) ? archidekt.decks.map(d => ({ id: d.id, name: String(d.name || "Untitled deck").slice(0, 200) })) : [],
    },
  }, 200, noStore);
}

// The relay's own copy of a Decks tab link, so the bracket check can find
// the deck's list (see DECK_LIST_URL). null unlinks.
async function storeDeckArchidektLink(env, podDeckId, archidektDeckId) {
  if (archidektDeckId == null) {
    await env.DB.prepare("DELETE FROM deck_archidekt_links WHERE deck_id = ?").bind(podDeckId).run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO deck_archidekt_links (deck_id, decklist_url) VALUES (?, ?)
     ON CONFLICT(deck_id) DO UPDATE SET decklist_url = excluded.decklist_url`
  ).bind(podDeckId, `https://archidekt.com/decks/${archidektDeckId}`).run();
}

async function handleMyDeckLink(request, env, session) {
  const body = await request.json().catch(() => ({}));
  const podDeckId = Number(body.podDeckId);
  if (!Number.isInteger(podDeckId) || podDeckId <= 0) return jsonResponse({ error: "Which deck?" }, 400);
  const deck = await env.DB.prepare("SELECT id FROM decks WHERE id = ? AND player_id = ?").bind(podDeckId, session.playerId || -1).first();
  if (!deck) return jsonResponse({ error: "That isn't one of your decks." }, 403);
  const archidektDeckId = body.archidektDeckId == null ? null : Number(body.archidektDeckId);
  const answer = await deckBridge(env, session, "pod-deck-link", {
    podDeckId,
    archidektDeckId,
    commanderUid: typeof body.commanderUid === "string" ? body.commanderUid : null,
  });
  if (!answer.ok) return jsonResponse({ error: answer.error || "Couldn't save the link. Try again." }, answer.status === 400 ? 400 : 502);
  try {
    await storeDeckArchidektLink(env, podDeckId, archidektDeckId);
  } catch (err) {
    console.error(`deck link store failed: ${err.message}`);
  }
  return jsonResponse(answer, 200, { "Cache-Control": "no-store" });
}

// One of the player's Archidekt decks, every card with the facts Build a
// Deck has for its candidates (type, mana value, price, Game Changer, mass
// land denial, extra turns, roles), so the upgrade can check the whole deck
// against its bracket -- not only the cards EDHREC lists.
// Read live: the deck from Archidekt (through the deck bridge, as `session`'s
// player), then Scryfall. Returns { payload, updatedAt } or { error, status }
// or { connected: false, reason }. Never stores anything itself.
async function readArchidektDeck(env, ctx, session, deckId) {
  const deck = await deckBridge(env, session, "archidekt-deck", { deckId });
  if (deck.error) return { error: deck.error, status: deck.status === 404 ? 404 : 502 };
  if (!deck.connected) return { connected: false, reason: deck.reason || "unavailable" };

  const uidOk = v => typeof v === "string" && DECK_BUILD_UUID_RE.test(v);
  const rows = (Array.isArray(deck.cards) ? deck.cards : []).filter(c => c && uidOk(c.uid)).slice(0, MY_DECK_MAX_CARDS);
  let scry;
  try {
    scry = await scryfallCollection([...new Set(rows.map(c => c.uid.toLowerCase()))]);
  } catch (err) {
    if (err.busy) return { error: err.message, status: 503, reason: "scryfall-busy" };
    return { error: `Couldn't look the deck's cards up on Scryfall: ${err.message}`, status: 502 };
  }
  const commanderRows = rows.filter(r => r.commander);
  const commanderCards = commanderRows.map(r => scry.get(r.uid.toLowerCase())).filter(Boolean);
  const identity = "WUBRG".split("").filter(l => commanderCards.some(c => (c.color_identity || []).includes(l))).join("");
  // From the caches only: a deck read spends Scryfall requests on its cards
  // (scryfallCollection, one per 75), nothing else.
  const tags = await deckBuilderTags(env, ctx, { cacheOnly: true });
  const roleInfo = await deckBuilderRoleTags(env, ctx, identity, { cacheOnly: true });
  const num = v => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

  const cards = [];
  const missing = [];
  for (const r of rows) {
    const c = scry.get(r.uid.toLowerCase());
    if (!c) { missing.push(r.name || r.uid); continue; }
    const oracleId = String(c.oracle_id || c.card_faces?.[0]?.oracle_id || "").toLowerCase();
    const typeLine = c.type_line || c.card_faces?.[0]?.type_line || "";
    const faces = c.card_faces && c.card_faces.length
      ? c.card_faces.map(f => ({ text: f.oracle_text || "", typeLine: f.type_line || "" }))
      : [{ text: c.oracle_text || "", typeLine }];
    const edhrecRank = num(c.edhrec_rank);
    cards.push({
      uid: c.id,
      oracleId,
      name: c.name,
      qty: Math.max(1, Number(r.qty) || 1),
      commander: !!r.commander,
      type: deckBuilderPrimaryType(typeLine),
      basic: /\bBasic\b/.test(typeLine) && /\bLand\b/.test(typeLine),
      cmc: num(c.cmc),
      price: num(c.prices?.usd) ?? num(c.prices?.usd_foil) ?? num(c.prices?.usd_etched),
      gameChanger: !!c.game_changer,
      massLandDenial: tags ? tags.massLandDenial.has(oracleId) : null,
      extraTurn: tags ? tags.extraTurn.has(oracleId) : null,
      roles: deckBuilderCardRoles(oracleId, edhrecRank, faces, roleInfo ? roleInfo.roles : null).roles,
    });
  }
  const payload = {
    connected: true,
    deckId,
    name: deck.name || null,
    url: `https://archidekt.com/decks/${deckId}`,
    commanders: cards.filter(c => c.commander).map(c => ({ name: c.name, uid: c.uid, oracleId: c.oracleId, cmc: c.cmc, colorIdentity: identity })),
    colorIdentity: identity,
    tagsChecked: !!tags,
    cards: cards.filter(c => !c.commander),
    // Cards Scryfall didn't know (a custom or very new card): left out of
    // the checks, and named so the page can say so.
    unknown: missing.slice(0, 20),
  };
  return { payload, updatedAt: typeof deck.updatedAt === "string" ? deck.updatedAt.slice(0, 40) : null };
}

// ---- Stored copies (deck_snapshots) ----
// A deck opens from its stored copy at once. The copy is re-read when
// Archidekt's deck list says the deck changed since (deckSnapshotStale), by
// the page in the background, by the Decks tab warming the decks you're
// likely to open, and by the hourly job for any copy over a day old.
const DECK_SNAPSHOT_MAX_AGE_HOURS = 20;
const DECK_SNAPSHOT_REFRESH_PER_RUN = 3;

function parseTime(text) {
  if (!text) return NaN;
  const t = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(text) ? text : `${String(text).replace(" ", "T")}Z`);
  return t;
}

// Out of date when Archidekt says the deck was edited at a different time
// than the copy holds; when Archidekt didn't say, when it's over a day old.
function deckSnapshotStale(snap, listUpdatedAt) {
  if (!snap) return true;
  const listed = parseTime(listUpdatedAt);
  const held = parseTime(snap.archidektUpdatedAt);
  if (Number.isFinite(listed)) return !Number.isFinite(held) || listed !== held;
  const age = Date.now() - parseTime(snap.fetchedAt);
  return !Number.isFinite(age) || age > DECK_SNAPSHOT_MAX_AGE_HOURS * 3600 * 1000;
}

// archidekt deck id -> { fetchedAt, archidektUpdatedAt, commanders } for
// one player, without the card lists.
async function deckSnapshotSummaries(env, playerId) {
  const { results } = await env.DB.prepare(
    `SELECT archidekt_deck_id, archidekt_updated_at, fetched_at, json_extract(payload_json, '$.commanders') AS commanders
     FROM deck_snapshots WHERE player_id = ?`
  ).bind(playerId).all();
  const out = new Map();
  for (const r of results) {
    let commanders = [];
    try { commanders = (JSON.parse(r.commanders || "[]") || []).map(c => c && c.name).filter(Boolean); } catch { commanders = []; }
    out.set(Number(r.archidekt_deck_id), { fetchedAt: r.fetched_at, archidektUpdatedAt: r.archidekt_updated_at, commanders });
  }
  return out;
}

async function readDeckSnapshot(env, playerId, deckId) {
  const row = await env.DB.prepare(
    "SELECT payload_json, archidekt_updated_at, fetched_at FROM deck_snapshots WHERE player_id = ? AND archidekt_deck_id = ?"
  ).bind(playerId, deckId).first();
  if (!row) return null;
  try {
    return { payload: JSON.parse(row.payload_json), archidektUpdatedAt: row.archidekt_updated_at, fetchedAt: row.fetched_at };
  } catch {
    return null;
  }
}

async function storeDeckSnapshot(env, playerId, deckId, payload, updatedAt) {
  await env.DB.prepare(
    `INSERT INTO deck_snapshots (player_id, archidekt_deck_id, payload_json, archidekt_updated_at, fetched_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(player_id, archidekt_deck_id) DO UPDATE SET payload_json = excluded.payload_json,
       archidekt_updated_at = excluded.archidekt_updated_at, fetched_at = excluded.fetched_at`
  ).bind(playerId, deckId, JSON.stringify(payload), updatedAt || null).run();
}

// GET /my-decks/cards?deckId=N[&refresh=1][&updatedAt=<Archidekt's>]
// The stored copy when there is one (cached: true, with fetchedAt and
// stale), else -- or with refresh=1 -- read live, stored, and answered
// (cached: false). updatedAt is the deck list's last edit for this deck,
// the page's to pass: it marks the copy stale, never changes what's stored.
async function handleMyDeckCards(env, ctx, session, url) {
  const deckId = Number(url.searchParams.get("deckId"));
  if (!Number.isInteger(deckId) || deckId <= 0) return jsonResponse({ error: "Which deck?" }, 400);
  const noStore = { "Cache-Control": "no-store" };
  const listUpdatedAt = String(url.searchParams.get("updatedAt") || "").slice(0, 40) || null;
  const playerId = session.playerId;
  if (playerId && url.searchParams.get("refresh") !== "1") {
    const snap = await readDeckSnapshot(env, playerId, deckId);
    if (snap) {
      return jsonResponse({
        ...snap.payload,
        cached: true,
        fetchedAt: snap.fetchedAt,
        stale: deckSnapshotStale(snap, listUpdatedAt),
      }, 200, noStore);
    }
  }
  const read = await readArchidektDeck(env, ctx, session, deckId);
  if (read.error) return jsonResponse({ error: read.error, ...(read.reason ? { reason: read.reason } : {}) }, read.status || 502);
  if (read.connected === false) return jsonResponse(read, 200, noStore);
  if (playerId) {
    try {
      await storeDeckSnapshot(env, playerId, deckId, read.payload, read.updatedAt || listUpdatedAt);
    } catch (err) {
      console.error(`deck snapshot store failed: ${err.message}`);
    }
  }
  return jsonResponse({ ...read.payload, cached: false, fetchedAt: new Date().toISOString(), stale: false }, 200, noStore);
}

// The hourly job: re-read the few oldest copies over a day old, each as its
// own player (their Discord id from players). A few per run keeps it well
// inside the 50-subrequest limit (about 3 each, more when a colour
// identity's role lists aren't cached yet). Failures are logged and the copy
// is left as it was, to be tried again next hour.
async function refreshDeckSnapshots(env, ctx) {
  const { results } = await env.DB.prepare(
    `SELECT s.player_id, s.archidekt_deck_id, p.discord_user_id
     FROM deck_snapshots s JOIN players p ON p.id = s.player_id
     WHERE s.fetched_at < datetime('now', ?) AND p.discord_user_id IS NOT NULL
     ORDER BY s.fetched_at ASC LIMIT ?`
  ).bind(`-${DECK_SNAPSHOT_MAX_AGE_HOURS} hours`, DECK_SNAPSHOT_REFRESH_PER_RUN).all();
  let refreshed = 0;
  for (const r of results) {
    const session = { playerId: r.player_id, discordUserId: String(r.discord_user_id) };
    try {
      const read = await readArchidektDeck(env, ctx, session, Number(r.archidekt_deck_id));
      if (read.payload) {
        await storeDeckSnapshot(env, r.player_id, Number(r.archidekt_deck_id), read.payload, read.updatedAt);
        refreshed++;
      } else if (read.status === 404) {
        // Deleted on Archidekt: drop the copy rather than retry it forever.
        await env.DB.prepare("DELETE FROM deck_snapshots WHERE player_id = ? AND archidekt_deck_id = ?").bind(r.player_id, r.archidekt_deck_id).run();
      } else {
        // Not connected / expired session: push it to the back of the queue.
        await env.DB.prepare("UPDATE deck_snapshots SET fetched_at = datetime('now') WHERE player_id = ? AND archidekt_deck_id = ?").bind(r.player_id, r.archidekt_deck_id).run();
      }
    } catch (err) {
      console.error(`deck snapshot refresh ${r.archidekt_deck_id} failed: ${err.message}`);
    }
  }
  return { checked: results.length, refreshed };
}

// Archidekt's numeric ids for up to 20 cards at a time (the page chunks a
// whole deck through this before creating it).
async function handleArchidektCardIds(request, env, session) {
  const body = await request.json().catch(() => ({}));
  const cards = (Array.isArray(body.cards) ? body.cards : []).slice(0, 21).map(c => ({
    name: typeof (c && c.name) === "string" ? c.name.slice(0, 200) : "",
    uid: c && typeof c.uid === "string" ? c.uid : null,
    oracleId: c && typeof c.oracleId === "string" ? c.oracleId : null,
  }));
  if (!cards.length) return jsonResponse({ ids: [] });
  if (cards.length > 20) return jsonResponse({ error: "At most 20 cards per call." }, 400);
  const answer = await deckBridge(env, session, "archidekt-card-ids", { cards });
  if (answer.error) return jsonResponse({ error: answer.error }, 502);
  if (!answer.connected) return jsonResponse({ connected: false, reason: answer.reason || "unavailable" }, 200, { "Cache-Control": "no-store" });
  return jsonResponse({ connected: true, ids: Array.isArray(answer.ids) ? answer.ids : [] }, 200, { "Cache-Control": "no-store" });
}

// A new deck on the player's Archidekt account; the trading app checks the
// card list (at most 120 rows, at most two commanders).
async function handleArchidektDeckCreate(request, env, session) {
  const body = await request.json().catch(() => ({}));
  const answer = await deckBridge(env, session, "archidekt-deck-create", {
    name: body.name,
    bracket: body.bracket,
    private: body.private !== false,
    description: typeof body.description === "string" ? body.description.slice(0, 2000) : "",
    cards: Array.isArray(body.cards) ? body.cards.slice(0, 121) : [],
  });
  if (answer.error && !answer.deckId) return jsonResponse({ error: answer.error }, answer.status === 400 ? 400 : 502);
  if (answer.connected === false) return jsonResponse({ connected: false, reason: answer.reason || "unavailable" }, 200);
  return jsonResponse(answer, 200, { "Cache-Control": "no-store" });
}

// ---------- /deck-builder/builds: saved Build a Deck results ----------
// GET    /deck-builder/builds          the caller's saved builds, newest
//                                      first, as summaries (no card lists)
// GET    /deck-builder/builds?id=N     one of them in full
// POST   /deck-builder/builds          save one ({ id } to overwrite one)
// DELETE /deck-builder/builds?id=N     remove one
// Every query is scoped to session.playerId: a player can only ever see,
// change or delete their own. What's saved is what the page sends
// (snapshotBuild in deck-builder.js), checked and bounded by
// deckBuilderCleanBuild below; the relay never trusts it beyond that.
const DECK_BUILDS_PER_PLAYER = 25;
const DECK_BUILD_STATUSES = new Set(["free", "deck", "missing"]);
const DECK_BUILD_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The page's save body -> exactly what gets stored, or { error }.
function deckBuilderCleanBuild(body) {
  if (!body || typeof body !== "object") return { error: "Send the build." };
  const text = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const num = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
  const id = v => (typeof v === "string" && DECK_BUILD_UUID_RE.test(v) ? v.toLowerCase() : null);
  const ids = (v, max) => [...new Set((Array.isArray(v) ? v : []).map(id).filter(Boolean))].slice(0, max);

  const commanders = (Array.isArray(body.commanders) ? body.commanders : []).map(v => text(v, 150)).filter(Boolean).slice(0, 2);
  const bracket = Number(body.bracket);
  if (!commanders.length || !DECK_BUILDER_BRACKET_SLUGS[bracket]) return { error: "Send the commander(s) and the bracket." };

  const o = body.options && typeof body.options === "object" ? body.options : {};
  const options = {
    budget: Math.round(num(o.budget, 0, 10000) ?? 0),
    excludeDeckCards: !!o.excludeDeckCards,
    pinned: ids(o.pinned, 200),
    excluded: ids(o.excluded, 200),
    theme: typeof o.theme === "string" && /^[a-z0-9-]{1,60}$/.test(o.theme) ? o.theme : null,
    request: text(o.request, 300),
    pairFallback: !!o.pairFallback,
    picks: (Array.isArray(o.picks) ? o.picks : []).filter(p => p && id(p.oracleId) && text(p.name, 150)).slice(0, 20).map(p => ({
      oracleId: id(p.oracleId),
      uid: id(p.uid),
      name: text(p.name, 150),
      type: text(p.type, 20) || "other",
      cmc: num(p.cmc, 0, 100),
      price: num(p.price, 0, 100000),
      gameChanger: !!p.gameChanger,
      massLandDenial: !!p.massLandDenial,
      extraTurn: !!p.extraTurn,
      roles: (Array.isArray(p.roles) ? p.roles : []).map(r => text(r, 20)).filter(Boolean).slice(0, 6),
      qty: Math.round(num(p.qty, 1, 999) ?? 1),
      decks: (Array.isArray(p.decks) ? p.decks : []).map(d => text(d, 80)).filter(Boolean).slice(0, 10),
    })),
  };

  const cards = (Array.isArray(body.cards) ? body.cards : []).filter(c => c && text(c.name, 150) && DECK_BUILD_STATUSES.has(c.status)).slice(0, 110).map(c => ({
    name: text(c.name, 150),
    oracleId: id(c.oracleId),
    status: c.status,
    price: num(c.price, 0, 100000),
    type: text(c.type, 20) || "other",
  }));
  if (!cards.length) return { error: "The build has no cards." };
  const basics = (Array.isArray(body.basics) ? body.basics : []).filter(b => b && text(b.name, 40)).slice(0, 10).map(b => ({
    name: text(b.name, 40),
    count: Math.round(num(b.count, 0, 99) ?? 0),
  }));
  const t = body.tally && typeof body.tally === "object" ? body.tally : {};
  const tally = {};
  for (const k of ["free", "deck", "missing", "unknownPrices"]) tally[k] = Math.round(num(t[k], 0, 200) ?? 0);
  tally.missingCost = Math.round((num(t.missingCost, 0, 1000000) ?? 0) * 100) / 100;
  // Spellbook's two-card combo verdict at save time (savedComboVerdict in
  // deck-builder.js); builds saved before it existed have none.
  const c = body.combos && typeof body.combos === "object" ? body.combos : null;
  const combos = c ? { checked: !!c.checked, count: Math.round(num(c.count, 0, 50) ?? 0) } : null;

  return {
    id: Number.isInteger(body.id) && body.id > 0 ? body.id : null,
    commander: commanders[0],
    commander2: commanders[1] || null,
    bracket,
    options,
    list: combos ? { cards, basics, tally, combos } : { cards, basics, tally },
  };
}

// A stored row -> what the page gets. Summaries leave the card list out.
function deckBuilderBuildOut(row, full) {
  let options = {};
  let list = { cards: [], basics: [], tally: {} };
  try { options = JSON.parse(row.options_json) || {}; } catch { /* keep {} */ }
  try { list = JSON.parse(row.cards_json) || list; } catch { /* keep empty */ }
  const out = {
    id: row.id,
    commanders: [row.commander, row.commander2].filter(Boolean),
    bracket: row.bracket,
    theme: options.theme || null,
    tally: list.tally || {},
    cardCount: (list.cards || []).length + (list.basics || []).reduce((n, b) => n + (b.count || 0), 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (full) Object.assign(out, { options, cards: list.cards || [], basics: list.basics || [] });
  return out;
}

async function handleDeckBuilderBuilds(request, env, session, url) {
  const playerId = session && session.playerId;
  if (!playerId) return jsonResponse({ error: "Sign in required" }, 401);
  const noStore = { "Cache-Control": "no-store" };
  const idParam = url.searchParams.get("id");
  const wantId = idParam != null ? Number(idParam) : null;
  if (idParam != null && !(Number.isInteger(wantId) && wantId > 0)) return jsonResponse({ error: "Bad id." }, 400);

  if (request.method === "GET") {
    if (wantId) {
      const row = await env.DB.prepare("SELECT * FROM deck_builds WHERE id = ? AND player_id = ?").bind(wantId, playerId).first();
      if (!row) return jsonResponse({ error: "No such saved build." }, 404);
      return jsonResponse({ build: deckBuilderBuildOut(row, true) }, 200, noStore);
    }
    const { results } = await env.DB.prepare(
      "SELECT * FROM deck_builds WHERE player_id = ? ORDER BY updated_at DESC, id DESC"
    ).bind(playerId).all();
    return jsonResponse({ builds: results.map(r => deckBuilderBuildOut(r, false)), max: DECK_BUILDS_PER_PLAYER }, 200, noStore);
  }

  if (request.method === "DELETE") {
    if (!wantId) return jsonResponse({ error: "Say which build." }, 400);
    const res = await env.DB.prepare("DELETE FROM deck_builds WHERE id = ? AND player_id = ?").bind(wantId, playerId).run();
    if (!res.meta || !res.meta.changes) return jsonResponse({ error: "No such saved build." }, 404);
    return jsonResponse({ ok: true }, 200, noStore);
  }

  // POST: save, or overwrite one of the caller's own.
  const clean = deckBuilderCleanBuild(await request.json().catch(() => null));
  if (clean.error) return jsonResponse({ error: clean.error }, 400);
  const optionsJson = JSON.stringify(clean.options);
  const cardsJson = JSON.stringify(clean.list);
  if (optionsJson.length > 40000 || cardsJson.length > 60000) return jsonResponse({ error: "That build is too big to save." }, 413);
  let id = clean.id;
  if (id) {
    const res = await env.DB.prepare(
      `UPDATE deck_builds SET commander = ?, commander2 = ?, bracket = ?, options_json = ?, cards_json = ?, updated_at = datetime('now')
       WHERE id = ? AND player_id = ?`
    ).bind(clean.commander, clean.commander2, clean.bracket, optionsJson, cardsJson, id, playerId).run();
    if (!res.meta || !res.meta.changes) return jsonResponse({ error: "No such saved build." }, 404);
  } else {
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM deck_builds WHERE player_id = ?").bind(playerId).first();
    if ((count && count.n) >= DECK_BUILDS_PER_PLAYER) {
      return jsonResponse({ error: `You have ${DECK_BUILDS_PER_PLAYER} saved builds, the most there's room for. Delete one to save this.`, reason: "full" }, 409);
    }
    const res = await env.DB.prepare(
      "INSERT INTO deck_builds (player_id, commander, commander2, bracket, options_json, cards_json) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(playerId, clean.commander, clean.commander2, clean.bracket, optionsJson, cardsJson).run();
    id = res.meta && res.meta.last_row_id;
  }
  const row = await env.DB.prepare("SELECT * FROM deck_builds WHERE id = ? AND player_id = ?").bind(id, playerId).first();
  return jsonResponse({ build: deckBuilderBuildOut(row, true) }, 200, noStore);
}

// ---------- POST /deck-builder/build-hints ----------
// Update the App lists new playgroup.gg decks for players to place in a
// bracket. When one's commander(s) match a saved Build a Deck build by the
// same player, the page pre-selects that build's bracket (and the potential
// Bracket 4 flag if the build found a two-card combo), with a note saying
// so. Saved builds are otherwise private (GET /deck-builder/builds is your
// own only), and whoever fills in Update the App is often not the deck's
// owner, so the matching happens here: the page sends the pending decks
// (player + commander), and gets back, per matching deck, only the build's
// bracket, its combo verdict, its save date and the owner's name -- never
// the owner's list of builds.
const BUILD_HINTS_MAX_DECKS = 60;

// One commander name for matching: front face only (Scryfall spells a
// double-faced commander "Front // Back", playgroup.gg usually just the
// front), no "(…)" deck disambiguation, accents folded, case and
// punctuation ignored.
function deckBuilderCommanderNameKey(name) {
  return String(name || "")
    .split(" // ")[0]
    .replace(/\s*\([^)]*\)\s*$/, "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// A deck's commander(s) as one key, order-insensitive. Takes a list of names
// or a deck name, where partner decks are "Name A/Name B" (a lone "/" -- a
// "//" belongs to one double-faced card).
function deckBuilderCommanderKey(names) {
  const list = Array.isArray(names) ? names : String(names || "").split(/(?<!\/)\/(?!\/)/);
  const keys = list.map(deckBuilderCommanderNameKey).filter(Boolean);
  return keys.length ? [...new Set(keys)].sort().join("|") : "";
}

// The most recent of a player's builds (newest first, as stored rows) whose
// commander(s) are the deck's, or null.
function deckBuilderPickBuildHint(rows, commander) {
  const key = deckBuilderCommanderKey(commander);
  if (!key) return null;
  return rows.find(r => deckBuilderCommanderKey([r.commander, r.commander2].filter(Boolean)) === key) || null;
}

async function handleDeckBuilderBuildHints(request, env, session) {
  const body = await request.json().catch(() => null);
  const text = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const decks = (Array.isArray(body && body.decks) ? body.decks : []).slice(0, BUILD_HINTS_MAX_DECKS)
    .map(d => ({ key: text(d && d.key, 40), player: text(d && d.player, 80), commander: text(d && d.commander, 300) }))
    .filter(d => d.key && d.player && d.commander);
  const noStore = { "Cache-Control": "no-store" };
  if (!decks.length) return jsonResponse({ hints: {} }, 200, noStore);

  const names = [...new Set(decks.map(d => d.player))];
  const { results: players } = await env.DB.prepare(
    "SELECT id, name FROM players WHERE name IN (SELECT value FROM json_each(?))"
  ).bind(JSON.stringify(names)).all();
  if (!players.length) return jsonResponse({ hints: {} }, 200, noStore);
  const idByName = new Map(players.map(p => [p.name, p.id]));
  const { results: rows } = await env.DB.prepare(
    `SELECT id, player_id, commander, commander2, bracket, cards_json, updated_at FROM deck_builds
     WHERE player_id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC, id DESC`
  ).bind(JSON.stringify(players.map(p => p.id))).all();

  const hints = {};
  for (const d of decks) {
    const playerId = idByName.get(d.player);
    if (!playerId) continue;
    const match = deckBuilderPickBuildHint(rows.filter(r => r.player_id === playerId), d.commander);
    if (!match) continue;
    let combos = null;
    try { combos = (JSON.parse(match.cards_json) || {}).combos || null; } catch { combos = null; }
    hints[d.key] = {
      bracket: match.bracket,
      // true / false once Spellbook answered at save time; null if unknown.
      combo: combos && combos.checked ? combos.count > 0 : null,
      savedAt: match.updated_at,
      owner: d.player,
      mine: playerId === (session && session.playerId),
    };
  }
  return jsonResponse({ hints }, 200, noStore);
}

async function handleDeckWinRates(env) {
  let data;
  try {
    data = await computeDeckWinRatesData(env, await getCurrentSeasonId(env));
  } catch (err) {
    return jsonResponse({ error: "Failed to compute Deck Win Rates from D1", detail: err.message }, 500);
  }
  return jsonResponse(data, 200, { "Cache-Control": "no-store" });
}

// ---------- GET /achievements, POST /achievements/backfill ----------

// Shared helpers every ACHIEVEMENTS entry below builds on, so ranking/
// grouping logic lives in one place instead of being reimplemented per
// achievement. Rows from either query below (see gatherAchievementContext)
// all carry player_id/name, so these work against both.
function groupByPlayer(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.player_id)) map.set(r.player_id, { playerId: r.player_id, name: r.name, rows: [] });
    map.get(r.player_id).rows.push(r);
  }
  return [...map.values()];
}
function sumField(rows, field) {
  return rows.reduce((s, r) => s + (r[field] || 0), 0);
}

// Cache-busts the /emblems/*.png files the same way index.html's own
// ?v=N busts app.js/style.css -- unlike those two, the emblem PNGs have
// no build step to bump a version number in, so this is a plain constant
// bumped by hand whenever the underlying image content changes (confirmed
// the hard way that a phone which had already loaded an older crop just
// kept serving it from cache, since the filename itself never changed).
// Bump this any time /emblems/*.png files get new content, even though
// their filenames stay the same.
//
// v5: every achievement's art replaced in one pass, and the art itself
// changed shape -- it's plain circular art now, with no title/description
// baked in (see renderAchievements in app.js). That used to be baked into
// the image, which is exactly what went stale and wrong when "The Wrench"
// got renamed to "Punching Bag" (the old art still read THE WRENCH), and
// what let two real typos ("Mest wins ky...", "Most 2od-place...") ship
// silently in art nobody proofread as text. Real HTML text can't drift
// from the title/description above it or carry a typo an image can hide.
//
// v6: re-cropped the 32 badges that came from one shared grid image. Its
// spiky frames touch or overlap between adjacent badges (confirmed by
// measuring: some columns have literally 0-6px of separation), so the
// first pass's rigid per-cell rectangle sometimes grabbed a sliver of a
// neighboring badge's frame along with the real one. Re-cropped with a
// nearest-seed (watershed) split instead of a fixed grid, so a touching
// pixel is assigned to whichever badge it actually belongs to.
const EMBLEM_CACHE_BUST = "9";
function emblemUrl(path) {
  return path ? `${path}?v=${EMBLEM_CACHE_BUST}` : path;
}
function avgField(rows, field) {
  const vals = rows.map(r => r[field]).filter(v => v !== null && v !== undefined);
  if (vals.length === 0) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}
// Ranks grouped-by-player entries by valueFn, dropping anyone below
// minGames or whose value comes back null/NaN (not enough data, not a
// real zero). ascending:true for "lowest wins" achievements (fewest
// mulligans, earliest exit).
function topPlayer(byPlayer, valueFn, { minGames = 1, ascending = false } = {}) {
  const scored = byPlayer
    .filter(p => p.rows.length >= minGames)
    .map(p => ({ playerId: p.playerId, name: p.name, value: valueFn(p.rows) }))
    .filter(p => p.value !== null && p.value !== undefined && !Number.isNaN(p.value));
  if (scored.length === 0) return null;
  scored.sort((a, b) => (ascending ? a.value - b.value : b.value - a.value));
  return scored[0];
}
// gameResults rows already carry win_con (see gatherAchievementContext) --
// this groups by player among wins matching `predicate(win_con)`, for the
// Timmy/Johnny awards below.
function winsByCondition(gameResults, predicate) {
  return groupByPlayer(gameResults.filter(r => r.result === 1 && predicate(r.win_con)));
}

// Below this, most achievements need at least a few games before a
// rate/average means anything -- a single lucky (or unlucky) game
// shouldn't win "saltiest player." Pure counting stats (most damage, most
// knockouts) deliberately don't use this; playing more games earning a
// higher total is the whole point of a season-long counting stat.
const MIN_GAMES_FOR_RATE = 3;

// A small, deliberately extensible list rather than one hardcoded query --
// adding another achievement means adding an entry here, not a redesign.
// `emblem` is a path (relative to the static site's own root, not this
// Worker) to a custom-illustrated badge PNG -- see renderAchievements in
// app.js and the /emblems directory. Cropped and chroma-keyed (black ->
// transparent) from one big AI-generated "badge grid" image, not drawn by
// hand -- replaced an earlier emoji-per-card version, which itself
// replaced a single repeated generic trophy icon. Each `compute(ctx)`
// returns
// {playerId, name, value, display} for the current season's winner, or
// null if there's not enough data yet (a genuine empty state, not an
// error). `display` is the exact string the frontend shows, computed here
// rather than assembled client-side from a generic {value, unit} pair,
// since these span plain counts, ratios, percentages, and averages that
// don't share one format.
const ACHIEVEMENTS = [
  {
    id: "season-champion",
    category: "standings",
    title: "Most Likely to Win",
    emblem: "emblems/season-champion.png",
    description: "Highest Player Adjusted Win Rate across the season.",
    compute(ctx) {
      const top = ctx.rankings[0];
      if (!top || top.wins + top.losses === 0) return null;
      return {
        playerId: top.playerId,
        name: top.player,
        value: top.rate,
        display: `${(top.rate * 100).toFixed(1)}% (${top.wins}-${top.losses})`,
      };
    },
  },
  {
    id: "second-place",
    category: "standings",
    title: "Silver Lining",
    emblem: "emblems/second-place.png",
    description: "2nd-highest Player Adjusted Win Rate across the season.",
    compute(ctx) {
      const second = ctx.rankings[1];
      if (!second || second.wins + second.losses === 0) return null;
      if (second.rate === ctx.rankings[0].rate) return null; // shared 1st place, so there is no 2nd
      return {
        playerId: second.playerId,
        name: second.player,
        value: second.rate,
        display: `${(second.rate * 100).toFixed(1)}% (${second.wins}-${second.losses})`,
      };
    },
  },
  {
    id: "third-place",
    category: "standings",
    title: "Bronze Age",
    emblem: "emblems/third-place.png",
    description: "3rd-highest Player Adjusted Win Rate across the season.",
    compute(ctx) {
      const third = ctx.rankings[2];
      if (!third || third.wins + third.losses === 0) return null;
      if (third.rate === ctx.rankings[1].rate) return null; // tied into the place above
      return {
        playerId: third.playerId,
        name: third.player,
        value: third.rate,
        display: `${(third.rate * 100).toFixed(1)}% (${third.wins}-${third.losses})`,
      };
    },
  },
  {
    id: "most-damage",
    category: "combat",
    title: "I Hate My Friends",
    emblem: "emblems/most-damage.png",
    description: "Most total damage dealt across the season.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => sumField(rows, "damage_dealt"));
      return winner && winner.value > 0 ? { ...winner, display: `${winner.value.toLocaleString()} damage` } : null;
    },
  },
  {
    id: "most-damage-game",
    category: "combat",
    title: "Overkill",
    emblem: "emblems/most-damage-game.png",
    description: "Most damage dealt in a single game.",
    compute(ctx) {
      let best = null;
      for (const r of ctx.eventStats) {
        if (!best || r.damage_dealt > best.value) best = { playerId: r.player_id, name: r.name, value: r.damage_dealt };
      }
      return best && best.value > 0 ? { ...best, display: `${best.value.toLocaleString()} damage in one game` } : null;
    },
  },
  {
    id: "most-healing",
    category: "table",
    title: "The Medic",
    emblem: "emblems/most-healing.png",
    description: "Most total healing done across the season.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => sumField(rows, "healing_done"));
      return winner && winner.value > 0 ? { ...winner, display: `${winner.value.toLocaleString()} healing` } : null;
    },
  },
  {
    id: "healing-ratio",
    category: "table",
    title: "The Pacifist",
    emblem: "emblems/healing-ratio.png",
    description: "Most healing done per point of damage dealt.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => {
        const damage = sumField(rows, "damage_dealt");
        const healing = sumField(rows, "healing_done");
        if (damage === 0 && healing === 0) return null;
        return healing / Math.max(damage, 1);
      }, { minGames: MIN_GAMES_FOR_RATE });
      return winner && { ...winner, display: `${winner.value.toFixed(2)}× healing per damage dealt` };
    },
  },
  {
    id: "most-knockouts",
    category: "combat",
    title: "Grim Reaper",
    emblem: "emblems/most-knockouts.png",
    description: "Most knockouts across the season.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => sumField(rows, "knockouts"));
      return winner && winner.value > 0 ? { ...winner, display: `${winner.value.toLocaleString()} knockouts` } : null;
    },
  },
  {
    id: "most-knockouts-game",
    category: "combat",
    title: "One-Man Army",
    emblem: "emblems/most-knockouts-game.png",
    description: "Most knockouts in a single game.",
    compute(ctx) {
      let best = null;
      for (const r of ctx.eventStats) {
        if (!best || r.knockouts > best.value) best = { playerId: r.player_id, name: r.name, value: r.knockouts };
      }
      return best && best.value > 0 ? { ...best, display: `${best.value} knockout${best.value === 1 ? "" : "s"} in one game` } : null;
    },
  },
  {
    id: "most-fun",
    category: "table",
    title: "Life of the Party",
    emblem: "emblems/most-fun.png",
    description: "Highest average self-reported fun rating.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => avgField(rows, "fun_rating"), { minGames: MIN_GAMES_FOR_RATE });
      return winner && { ...winner, display: `${winner.value.toFixed(1)} avg fun rating` };
    },
  },
  {
    id: "saltiest",
    category: "table",
    title: "Tilted",
    emblem: "emblems/saltiest.png",
    description: "Highest average self-reported salt rating.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => avgField(rows, "salt_rating"), { minGames: MIN_GAMES_FOR_RATE });
      return winner && { ...winner, display: `${winner.value.toFixed(1)} avg salt rating` };
    },
  },
  {
    id: "most-mulligans",
    category: "tempo",
    title: "Bad Hands",
    emblem: "emblems/most-mulligans.png",
    description: "Most mulligans taken across the season.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => sumField(rows, "mulligans_taken"));
      return winner && winner.value > 0 ? { ...winner, display: `${winner.value} mulligan${winner.value === 1 ? "" : "s"}` } : null;
    },
  },
  {
    id: "fewest-mulligans",
    category: "tempo",
    title: "Lucky Draw",
    emblem: "emblems/fewest-mulligans.png",
    description: "Lowest average mulligans taken per game.",
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => avgField(rows, "mulligans_taken"), { minGames: MIN_GAMES_FOR_RATE, ascending: true });
      return winner && { ...winner, display: `${winner.value.toFixed(2)} avg mulligans` };
    },
  },
  {
    id: "combat-wins",
    category: "combat",
    title: "Timmy Award",
    emblem: "emblems/combat-wins.png",
    description: "Most wins by combat damage.",
    compute(ctx) {
      const winner = topPlayer(winsByCondition(ctx.gameResults, wc => wc === "combat"), rows => rows.length);
      return winner && { ...winner, display: `${winner.value} combat win${winner.value === 1 ? "" : "s"}` };
    },
  },
  {
    id: "altwin-wins",
    category: "playstyle",
    title: "Johnny Award",
    emblem: "emblems/altwin-wins.png",
    description: "Most wins by a non-combat win condition.",
    compute(ctx) {
      const winner = topPlayer(winsByCondition(ctx.gameResults, wc => !!wc && wc !== "combat"), rows => rows.length);
      return winner && { ...winner, display: `${winner.value} alt-win-con win${winner.value === 1 ? "" : "s"}` };
    },
  },
  {
    id: "front-runner",
    category: "playstyle",
    title: "Front Runner",
    emblem: "emblems/front-runner.png",
    description: "Best win rate in games they went first.",
    compute(ctx) {
      const wentFirst = groupByPlayer(ctx.gameResults.filter(r => r.starting_player_id === r.player_id));
      const winner = topPlayer(wentFirst, rows => sumField(rows, "result") / rows.length, { minGames: MIN_GAMES_FOR_RATE });
      if (!winner) return null;
      const games = wentFirst.find(p => p.playerId === winner.playerId).rows.length;
      return { ...winner, display: `${Math.round(winner.value * 100)}% win rate going first (${games} games)` };
    },
  },
  {
    id: "closest-call",
    category: "survival",
    title: "Nine Lives",
    emblem: "emblems/closest-call.png",
    description: "Won with the lowest life total remaining.",
    compute(ctx) {
      const resultByKey = new Map(ctx.gameResults.map(r => [`${r.game_id}:${r.player_id}`, r.result]));
      let best = null;
      for (const r of ctx.eventStats) {
        if (r.ending_life === null || r.ending_life === undefined) continue;
        if (resultByKey.get(`${r.game_id}:${r.player_id}`) !== 1) continue;
        if (!best || r.ending_life < best.value) best = { playerId: r.player_id, name: r.name, value: r.ending_life };
      }
      return best && { ...best, display: `Won with ${best.value} life left` };
    },
  },
  {
    id: "untouchable",
    category: "survival",
    title: "Untouchable",
    emblem: "emblems/untouchable.png",
    description: "Won with the highest life total remaining.",
    compute(ctx) {
      const resultByKey = new Map(ctx.gameResults.map(r => [`${r.game_id}:${r.player_id}`, r.result]));
      let best = null;
      for (const r of ctx.eventStats) {
        if (r.ending_life === null || r.ending_life === undefined) continue;
        if (resultByKey.get(`${r.game_id}:${r.player_id}`) !== 1) continue;
        if (!best || r.ending_life > best.value) best = { playerId: r.player_id, name: r.name, value: r.ending_life };
      }
      return best && { ...best, display: `Won with ${best.value} life left` };
    },
  },
  {
    id: "bridesmaid",
    category: "standings",
    title: "Bridesmaid",
    emblem: "emblems/bridesmaid.png",
    description: "Most 2nd-place finishes across the season.",
    compute(ctx) {
      const winner = topPlayer(groupByPlayer(ctx.gameResults.filter(r => r.place === 2)), rows => rows.length);
      return winner && { ...winner, display: `${winner.value} second-place finish${winner.value === 1 ? "" : "es"}` };
    },
  },
  {
    id: "wooden-spoon",
    category: "standings",
    title: "Wooden Spoon",
    emblem: "emblems/wooden-spoon.png",
    description: "Most last-place finishes across the season.",
    compute(ctx) {
      const winner = topPlayer(groupByPlayer(ctx.gameResults.filter(r => r.place === r.pod_size)), rows => rows.length);
      return winner && { ...winner, display: `${winner.value} last-place finish${winner.value === 1 ? "" : "es"}` };
    },
  },
  {
    id: "longest-survivor",
    category: "survival",
    title: "Last One Standing",
    emblem: "emblems/longest-survivor.png",
    description: "Highest average turn of elimination in games they lost.",
    compute(ctx) {
      const winner = topPlayer(groupByPlayer(ctx.gameResults.filter(r => r.result === 0)), rows => avgField(rows, "tov"), { minGames: MIN_GAMES_FOR_RATE });
      return winner && { ...winner, display: `Avg turn ${winner.value.toFixed(1)} when eliminated` };
    },
  },
  {
    id: "early-exit",
    category: "survival",
    title: "Early Exit",
    emblem: "emblems/early-exit.png",
    description: "Lowest average turn of elimination in games they lost.",
    compute(ctx) {
      const winner = topPlayer(groupByPlayer(ctx.gameResults.filter(r => r.result === 0)), rows => avgField(rows, "tov"), { minGames: MIN_GAMES_FOR_RATE, ascending: true });
      return winner && { ...winner, display: `Avg turn ${winner.value.toFixed(1)} when eliminated` };
    },
  },
  {
    id: "most-decks",
    category: "playstyle",
    title: "Brewmaster",
    emblem: "emblems/most-decks.png",
    description: "Most different decks piloted across the season.",
    compute(ctx) {
      const byPlayer = new Map();
      for (const r of ctx.gameResults) {
        if (!byPlayer.has(r.player_id)) byPlayer.set(r.player_id, { playerId: r.player_id, name: r.name, decks: new Set() });
        byPlayer.get(r.player_id).decks.add(r.deck_id);
      }
      let best = null;
      for (const p of byPlayer.values()) {
        if (!best || p.decks.size > best.value) best = { playerId: p.playerId, name: p.name, value: p.decks.size };
      }
      return best && best.value > 0 ? { ...best, display: `${best.value} different deck${best.value === 1 ? "" : "s"}` } : null;
    },
  },
  {
    id: "most-popoffs",
    category: "playstyle",
    title: "Went Off",
    emblem: "emblems/most-popoffs.png",
    description: "Most pop-off turns across the season.",
    compute(ctx) {
      const winner = topPlayer(groupByPlayer(ctx.gameResults), rows => sumField(rows, "pop_off"));
      return winner && winner.value > 0 ? { ...winner, display: `${winner.value} pop-off${winner.value === 1 ? "" : "s"}` } : null;
    },
  },
  {
    id: "most-disruptions",
    category: "playstyle",
    title: "Punching Bag",
    emblem: "emblems/most-disruptions.png",
    description: "Most times disrupted across the season.",
    compute(ctx) {
      const winner = topPlayer(groupByPlayer(ctx.gameResults), rows => sumField(rows, "disruptions"));
      return winner && winner.value > 0 ? { ...winner, display: `Disrupted ${winner.value} time${winner.value === 1 ? "" : "s"}` } : null;
    },
  },
  {
    id: "best-recovery-rate",
    category: "playstyle",
    title: "Comeback Kid",
    emblem: "emblems/best-recovery-rate.png",
    description: "Best recovery rate after being disrupted.",
    compute(ctx) {
      const byPlayer = groupByPlayer(ctx.gameResults);
      const winner = topPlayer(byPlayer, rows => {
        const disruptions = sumField(rows, "disruptions");
        if (disruptions === 0) return null; // never disrupted -- nothing to recover from, not a perfect score
        return sumField(rows, "recoveries") / disruptions;
      }, { minGames: MIN_GAMES_FOR_RATE });
      if (!winner) return null;
      const rows = byPlayer.find(p => p.playerId === winner.playerId).rows;
      const disruptions = sumField(rows, "disruptions");
      return { ...winner, display: `${Math.round(winner.value * 100)}% recovery rate (${disruptions} disruption${disruptions === 1 ? "" : "s"})` };
    },
  },
  {
    id: "longest-turn",
    category: "tempo",
    title: "Analysis Paralysis",
    emblem: "emblems/longest-turn.png",
    description: "Longest single turn across the season.",
    compute(ctx) {
      let best = null;
      for (const r of ctx.eventStats) {
        if (!best || r.longest_turn_seconds > best.value) best = { playerId: r.player_id, name: r.name, value: r.longest_turn_seconds };
      }
      if (!best || best.value <= 0) return null;
      const minutes = Math.floor(best.value / 60);
      const seconds = best.value % 60;
      const display = minutes > 0 ? `${minutes}m ${seconds}s turn` : `${seconds}s turn`;
      return { ...best, display };
    },
  },
  {
    id: "shortest-turn",
    category: "tempo",
    title: "Speedrun",
    emblem: "emblems/shortest-turn.png",
    description: "Lowest average turn length across the season.",
    // Season-wide average (sum of every turn's seconds / total turns taken),
    // not a single fastest turn -- a single instant reading is too easily
    // one logging artifact (two pass_turn events landing in the same
    // wall-clock second) deciding the whole trophy; an average absorbs one
    // outlier instead of being defined by it. Same minGames gate as the
    // other rate-based achievements (fewest mulligans, etc.) so a player
    // with only one or two games can't win on a tiny sample.
    compute(ctx) {
      const winner = topPlayer(ctx.eventStatsByPlayer, rows => {
        const totalTurns = sumField(rows, "turn_count");
        return totalTurns > 0 ? sumField(rows, "total_turn_seconds") / totalTurns : null;
      }, { minGames: MIN_GAMES_FOR_RATE, ascending: true });
      if (!winner) return null;
      const rounded = Math.round(winner.value);
      const minutes = Math.floor(rounded / 60);
      const seconds = rounded % 60;
      const display = minutes > 0 ? `${minutes}m ${seconds}s avg turn` : `${seconds}s avg turn`;
      return { ...winner, display };
    },
  },
];

// Trophy Case shelf order and labels -- every ACHIEVEMENTS entry's
// `category` is one of these ids. Returned as-is by GET /trophy-case so the
// client never hardcodes the grouping.
const ACHIEVEMENT_CATEGORIES = [
  { id: "standings", label: "Standings" },
  { id: "combat", label: "Combat" },
  { id: "survival", label: "Survival" },
  { id: "playstyle", label: "Playstyle" },
  { id: "table", label: "Table" },
  { id: "tempo", label: "Draws & Tempo" },
];
// Current achievements only. season_awards still holds rows for retired
// ids (they were cut after Season 2 minted); every Trophy Case read goes
// through this map so those rows are ignored consistently.
const ACHIEVEMENT_BY_ID = new Map(ACHIEVEMENTS.map(a => [a.id, a]));
// New/Defending/Dethroned compare the two most recent minted seasons, so
// they stay off until there are two to compare.
const TROPHY_STATUS_MIN_MINTED_SEASONS = 2;
const MAX_TROPHY_PINS = 3;

// One season's worth of raw material every achievement above draws from --
// gathered once per request, not once per achievement, since several
// achievements share the same two row sets. eventStats comes from
// game_event_stats (the playgroup.gg event-log-derived table); gameResults
// comes from game_results (the submitted-game table, already carrying
// place/tov/win_con/starting_player_id via the joins below) -- see
// schema.sql for both.
// A player with no linked playgroup.gg account (playgroup_user_id NULL --
// inactive, never played, etc.) is excluded at the SQL level below, the
// same rule GET /players, /rankings, /games and /deck-win-rates all use
// now, so an achievement can never crown them a winner. Filtering once
// here, at the one place every achievement's compute() reads from, means
// every achievement is covered without each one needing its own exclusion
// check -- next-highest-ranked eligible player wins instead, same as if
// the excluded player had simply not played.

async function gatherAchievementContext(env, seasonId) {
  const [eventStatsRes, gameResultsRes, rankingsData] = await Promise.all([
    env.DB.prepare(`
      SELECT s.game_id, s.player_id, p.name, s.damage_dealt, s.healing_done, s.knockouts,
             s.fun_rating, s.salt_rating, s.mulligans_taken, s.self_rating,
             s.damage_taken, s.healing_received, s.ending_life,
             s.pauses_called, s.pause_seconds, s.undos, s.longest_turn_seconds, s.shortest_turn_seconds,
             s.turn_count, s.total_turn_seconds
      FROM game_event_stats s
      JOIN games g ON g.id = s.game_id
      JOIN players p ON p.id = s.player_id
      WHERE g.season_id = ? AND p.playgroup_user_id IS NOT NULL AND p.active = 1
    `).bind(seasonId).all(),
    env.DB.prepare(`
      SELECT gr.game_id, gr.player_id, p.name, gr.place, gr.result, gr.tov, gr.deck_id,
             gr.pop_off, gr.disruptions, gr.recoveries, gr.games_clearly_behind,
             g.pod_size, g.win_con, g.starting_player_id
      FROM game_results gr
      JOIN games g ON g.id = gr.game_id
      JOIN players p ON p.id = gr.player_id
      WHERE g.season_id = ? AND p.playgroup_user_id IS NOT NULL AND p.active = 1
    `).bind(seasonId).all(),
    // Reuses the same Player Adjusted Win Rate formula the (currently
    // otherwise-unused) GET /rankings already computes -- verified exact
    // against the spreadsheet's own cached values, so "Season Champion"
    // below crowns the same player the Player Win Rates tab would call
    // #1, not a second, different opinion about who's winning.
    computeRankingsData(env, seasonId),
  ]);
  const eventStats = eventStatsRes.results;
  const gameResults = gameResultsRes.results;
  const rankings = rankingsData.rankings;
  return {
    eventStats, gameResults, rankings,
    eventStatsByPlayer: groupByPlayer(eventStats),
  };
}

// The same season context with one player's rows removed from every source
// a compute() can read. Every compute is a pure function of ctx, so running
// it again on this gives "the best result by anyone else" -- the runner-up.
// For the fixed-index ranking trophies that naturally means the next
// finisher down (Most Likely to Win -> 2nd place, Silver Lining -> 3rd,
// Bronze Age -> 4th); for single-game trophies it's the best game by a
// different player, not the winner's own second-best game.
function ctxWithoutPlayer(ctx, playerId) {
  const eventStats = ctx.eventStats.filter(r => r.player_id !== playerId);
  return {
    eventStats,
    gameResults: ctx.gameResults.filter(r => r.player_id !== playerId),
    rankings: ctx.rankings.filter(r => r.playerId !== playerId),
    eventStatsByPlayer: groupByPlayer(eventStats),
  };
}

// Winners and runner-up for every achievement, in ACHIEVEMENTS order. A tie
// is shared: everyone whose value exactly equals the best one wins it, and
// the runner-up is the best of whoever is left. Found by taking the winner
// out and computing again until the value changes, so no compute() has to
// know about ties. Ties are on the real value, not the rounded `display`
// (two 4.4 averages can differ further down). Alphabetical, so the order
// never depends on what order D1 returned the rows in.
function computeSeasonAchievements(ctx) {
  const ctxByExcluded = new Map([["", ctx]]);
  return ACHIEVEMENTS.map(a => {
    const winners = [];
    let rest = ctx;
    let next = a.compute(rest);
    while (next && (!winners.length || next.value === winners[0].value)) {
      winners.push(next);
      const key = winners.map(w => w.playerId).sort((x, y) => x - y).join(",");
      if (!ctxByExcluded.has(key)) ctxByExcluded.set(key, ctxWithoutPlayer(rest, next.playerId));
      rest = ctxByExcluded.get(key);
      next = a.compute(rest);
    }
    winners.sort((x, y) => x.name.localeCompare(y.name));
    return { id: a.id, winners, runnerUp: next };
  });
}

// ---------- Season-close Discord announcement ----------

const PLACE_ORDINAL = { 1: "First", 2: "Second", 3: "Third" };
const PLACE_EMOJI = { 1: "🥇", 2: "🥈", 3: "🥉" };

// Picks a player's best deck for the season-winners announcement: highest
// win rate among decks with gamesPlayed >= MIN_GAMES_FOR_RATE (same floor
// used everywhere else a rate-based winner is picked -- see ACHIEVEMENTS).
// Falls back to whichever deck they played the most if nothing clears that
// floor, rather than omitting the line -- a real top-3 finisher always gets
// a best-deck callout.
function pickBestDeck(decks) {
  if (!decks.length) return null;
  const qualifying = decks.filter(d => d.gamesPlayed >= MIN_GAMES_FOR_RATE);
  if (qualifying.length) {
    return qualifying.slice().sort((a, b) => b.winRate - a.winRate || b.gamesPlayed - a.gamesPlayed)[0];
  }
  return decks.slice().sort((a, b) => b.gamesPlayed - a.gamesPlayed || b.winRate - a.winRate)[0];
}

// Gathers everything formatSeasonWinnersMessage needs. Reuses
// gatherAchievementContext's own rankings (same playgroup_user_id filter,
// same wins+losses===0 null guard as season-champion/second-place/
// third-place) so this can never disagree with the Trophy Case for this
// season -- deliberately not a second, different standings computation.
// players.discord_user_id may be null for a top-3 finisher never manually
// linked -- callers fall back to their plain name, never fail.
// `precomputed` is the { achievementCtx, computed } the close path already
// built while minting; without it (the debug route) this computes the same
// thing itself but never mints.
async function gatherSeasonWinnersData(env, seasonId, precomputed = null) {
  const [achievementCtx, deckWinRatesData, seasonRow] = await Promise.all([
    precomputed ? precomputed.achievementCtx : gatherAchievementContext(env, seasonId),
    computeDeckWinRatesData(env, seasonId),
    env.DB.prepare("SELECT label FROM seasons WHERE id = ?").bind(seasonId).first(),
  ]);
  const computed = precomputed ? precomputed.computed : computeSeasonAchievements(achievementCtx);

  const deckDataByPlayerName = new Map(deckWinRatesData.players.map(p => [p.player, p]));

  // Place is 1 + how many players finished strictly ahead, so tied players
  // share a place and the next one is skipped -- the same rule season-champion/
  // second-place/third-place share their trophies by, so this always agrees
  // with the Trophy Case.
  const placements = achievementCtx.rankings.map(r => {
    const place = 1 + achievementCtx.rankings.filter(o => o.rate > r.rate).length;
    if (place > 3 || r.wins + r.losses === 0) return null;
    const deckData = deckDataByPlayerName.get(r.player);
    return {
      place,
      playerId: r.playerId,
      playerName: r.player,
      winRate: r.rate,
      wins: r.wins,
      losses: r.losses,
      bestDeck: pickBestDeck(deckData ? deckData.decks : []),
      discordUserId: null, // filled in below
    };
  }).filter(Boolean);

  const haul = computeTrophyHaul(computed);

  const people = [...placements, ...(haul ? haul.players : [])];
  if (people.length) {
    const ids = [...new Set(people.map(p => p.playerId))];
    const placeholders = ids.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT id, discord_user_id FROM players WHERE id IN (${placeholders})`
    ).bind(...ids).all();
    const discordIdByPlayerId = Object.fromEntries(results.map(r => [r.id, r.discord_user_id]));
    for (const p of people) p.discordUserId = discordIdByPlayerId[p.playerId] || null;
  }

  return {
    seasonId,
    seasonLabel: seasonRow ? seasonRow.label : `Season ${seasonId}`,
    placements,
    haul,
  };
}

// Who won the most trophies in one season: every player tied at the top,
// alphabetical. A shared trophy counts in full for each of its winners. `computed` comes from computeSeasonAchievements, so it only
// ever covers current achievements.
function computeTrophyHaul(computed) {
  const byPlayer = new Map();
  for (const c of computed) {
    for (const w of c.winners) {
      const entry = byPlayer.get(w.playerId) || { playerId: w.playerId, playerName: w.name, count: 0 };
      entry.count++;
      byPlayer.set(w.playerId, entry);
    }
  }
  if (!byPlayer.size) return null;
  const top = Math.max(...[...byPlayer.values()].map(e => e.count));
  const players = [...byPlayer.values()]
    .filter(e => e.count === top)
    .sort((a, b) => a.playerName.localeCompare(b.playerName))
    .map(e => ({ playerId: e.playerId, playerName: e.playerName, discordUserId: null }));
  return { count: top, players };
}

// Discord-markdown announcement text in Tonk Tonk's established
// goblin-merchant voice (see archidekt-trading-app's _worker.js -- no shared
// voice module across repos, this is hand-matched). Win rate + W-L record
// matches the exact display format season-champion/second-place/third-place
// already use in-app, for consistency. A finisher with no linked Discord
// account gets their plain bolded name instead of an @mention.
function formatSeasonWinnersMessage(data) {
  const mention = p => (p.discordUserId ? `<@${p.discordUserId}>` : `**${p.playerName}**`);
  const lines = [
    `🔔 Tonk Tonk ring the big bell! **${data.seasonLabel} Winners** is in, come see who top the pod this time!`,
    "",
  ];
  for (const p of data.placements) {
    const pct = (p.winRate * 100).toFixed(1);
    const deckLine = p.bestDeck
      ? `best deck **${p.bestDeck.deck}** (${(p.bestDeck.winRate * 100).toFixed(1)}% over ${p.bestDeck.gamesPlayed} games)`
      : "no deck logged this season, hmm";
    lines.push(`${PLACE_EMOJI[p.place]} **${PLACE_ORDINAL[p.place]} Place** — ${mention(p)}, ${pct}% win rate (${p.wins}-${p.losses}), ${deckLine}!`);
  }
  if (data.haul) {
    const names = data.haul.players.map(mention);
    const who = joinNames(names);
    const each = names.length > 1 ? " each" : "";
    const noun = data.haul.count === 1 ? "trophy" : "trophies";
    lines.push("", `🏆 Biggest haul: ${who}${each} walk away with **${data.haul.count} ${noun}**! Tonk Tonk need bigger shelf!`);
  }
  lines.push("", "🤑 Great season, everybody! Tonk Tonk already sharpening deals for the next one, come back soon!");
  return lines.join("\n");
}

// Best-effort: called from computeAndMintSeason's waitUntil (and, to resend
// by hand, handleSeasonAnnounce), never
// awaited on the request/response path. Posts to archidekt-trading-app's
// shared-secret-gated relay endpoint rather than holding a copy of the real
// Discord bot token here. Throws on any failure -- the caller's
// ctx.waitUntil.catch() logs it; never surfaced to whoever closed the
// season, never retried, never undoes the close.
async function announceSeasonWinners(env, seasonId, precomputed = null) {
  const data = await gatherSeasonWinnersData(env, seasonId, precomputed);
  if (!data.placements.length) {
    console.log(`Season ${seasonId} closed with no eligible finishers -- skipping Discord announcement.`);
    return;
  }
  const content = formatSeasonWinnersMessage(data);
  const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/season-winners-announce`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Season-Announce-Key": env.SEASON_ANNOUNCE_API_KEY,
    },
    body: JSON.stringify({ channelName: "season_winners", content }),
  });
  if (!res.ok) {
    throw new Error(`archidekt-trading-app season-winners-announce failed: HTTP ${res.status} ${await res.text().catch(() => "")}`);
  }
}

// POST /season-announce?season=<id> -- X-Internal-Key only: sends a finished
// season's winners post (again), for when the automatic one failed. Run from
// .github/workflows/announce-season-winners.yml.
async function handleSeasonAnnounce(env, url) {
  const seasonId = Number(url.searchParams.get("season"));
  if (!Number.isInteger(seasonId) || seasonId <= 0) return jsonResponse({ error: "?season must be a season id" }, 400);
  const minted = await env.DB.prepare("SELECT 1 FROM season_awards WHERE season_id = ? LIMIT 1").bind(seasonId).first();
  if (!minted) return jsonResponse({ error: `Season ${seasonId}'s trophies aren't locked in yet.` }, 409);
  try {
    await announceSeasonWinners(env, seasonId);
  } catch (err) {
    return jsonResponse({ error: err.message }, 502);
  }
  return jsonResponse({ ok: true, seasonId }, 200);
}

// Hourly backstop: when the next league starts, the old season only locks in
// once someone opens it, which the Trophies tab doesn't do by default.
async function lockInEndedSeasons(env, execCtx) {
  const { results } = await env.DB.prepare(`
    SELECT id, playgroup_league_id FROM seasons s
    WHERE closed_at IS NULL AND playgroup_league_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM games g WHERE g.season_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM season_awards a WHERE a.season_id = s.id)
  `).all();
  if (!results.length) return;
  const activeLeague = await getActiveLeagueId(env);
  for (const s of results) {
    if (String(s.playgroup_league_id) !== String(activeLeague.id)) await computeAndMintSeason(env, s.id, execCtx);
  }
}

// Debug/verification aid ONLY -- computes and returns the exact data and
// exact message string announceSeasonWinners would fire, without ever
// calling archidekt-trading-app or Discord. ?season= optional (defaults to
// the current, possibly-still-open season via resolveSeasonId). Exists so
// the exact text can always be reviewed before a real season close, per the
// standing "never test-post to real Discord without sign-off" rule.
async function handleDebugSeasonWinners(request, env) {
  const url = new URL(request.url);
  const seasonParam = url.searchParams.get("season");
  let seasonId;
  try {
    seasonId = seasonParam ? Number(seasonParam) : await resolveSeasonId(env);
  } catch (err) {
    return jsonResponse({ error: "Failed to resolve current season from playgroup.gg", detail: err.message }, 502);
  }
  const data = await gatherSeasonWinnersData(env, seasonId);
  const message = data.placements.length ? formatSeasonWinnersMessage(data) : null;
  return jsonResponse({ seasonId, data, message }, 200, { "Cache-Control": "no-store" });
}

// ---------- Season video ----------

// Everything the closing-ceremony video shows, one season each (`?` is the
// season id). season-video/build-season.mjs also reads this object straight
// out of this file for local builds, so keep it a plain literal.
const SEASON_VIDEO_SQL = {
  season: `SELECT id, label, closed_at FROM seasons WHERE id = ?`,
  awards: `
    SELECT a.achievement_id id, p.name winner, a.display, rp.name runnerUp, a.runner_up_display runnerUpDisplay
    FROM season_awards a JOIN players p ON p.id = a.player_id
    LEFT JOIN players rp ON rp.id = a.runner_up_player_id
    WHERE a.season_id = ? ORDER BY a.rowid`,
  decks: `
    SELECT d.name deck, p.name player, d.color_identity ci, d.commander_art_url art,
           count(*) played, sum(r.result) wins
    FROM game_results r JOIN games g ON g.id = r.game_id
    JOIN decks d ON d.id = r.deck_id JOIN players p ON p.id = r.player_id
    WHERE g.season_id = ? GROUP BY d.id ORDER BY played DESC, wins DESC, d.name`,
  games: `
    SELECT g.game_num num, g.played_at date, g.pod_size pod, p.name winner, d.name deck,
           d.commander_art_url art, d.color_identity ci, r.knockouts kos
    FROM games g JOIN game_results r ON r.game_id = g.id AND r.result = 1
    JOIN players p ON p.id = r.player_id JOIN decks d ON d.id = r.deck_id
    WHERE g.season_id = ? ORDER BY g.game_num`,
  players: `
    SELECT p.name, count(*) games, sum(r.result) wins, sum(r.knockouts) kos, sum(r.pop_off) popoffs
    FROM game_results r JOIN games g ON g.id = r.game_id JOIN players p ON p.id = r.player_id
    WHERE g.season_id = ? GROUP BY p.id ORDER BY wins DESC, kos DESC`,
};

// GET /season-video-data?season=<id> -- X-Internal-Key only (see the router):
// the season-video GitHub workflow reads it to build the video. Refuses a
// season whose trophies aren't locked in, so it can't leak a live season's
// standings and a video can't be built from results that may still change.
async function handleSeasonVideoData(env, url) {
  const seasonId = Number(url.searchParams.get("season"));
  if (!Number.isInteger(seasonId) || seasonId <= 0) return jsonResponse({ error: "?season must be a season id" }, 400);
  const run = async key => (await env.DB.prepare(SEASON_VIDEO_SQL[key]).bind(seasonId).all()).results;
  const [[season], awards] = await Promise.all([run("season"), run("awards")]);
  if (!season) return jsonResponse({ error: `Unknown season ${seasonId}` }, 404);
  if (!awards.length) return jsonResponse({ error: `${season.label}'s trophies aren't locked in yet.` }, 409);
  const [decks, games, players] = await Promise.all([run("decks"), run("games"), run("players")]);
  return jsonResponse({ season, awards, decks, games, players }, 200, { "Cache-Control": "no-store" });
}

// Starts .github/workflows/season-video.yml, which renders the season's video
// and publishes it to the app. Best-effort like every other dispatch: without
// a video the Closing Ceremony just opens on its step-by-step trophies, and
// the workflow can be run by hand.
async function requestSeasonVideo(env, seasonId) {
  const err = await dispatchGithubEvent(env, "season-video", { season: seasonId });
  if (err) throw new Error(err);
}

// Freezes a season's winners permanently the first time it's read as
// concluded (called from handleAchievements right after it computes real
// winners for an inactive season) -- see the Trophy Case feature. A
// COUNT short-circuit makes every read after the first one this season
// free, and doubles as the race guard: two near-simultaneous first-reads
// both pass this check, but the INSERT OR IGNORE + (season_id,
// achievement_id, player_id) PRIMARY KEY below makes the loser of that race a
// no-op per row rather than a duplicate or an error, same reasoning
// resolveSeasonId's own INSERT OR IGNORE already relies on. Takes the
// computeSeasonAchievements result this same request already built rather
// than recomputing anything. Written as one batch, so a season is either
// fully minted or not at all -- a failure part-way can never leave a
// partial season that the COUNT check would then treat as done. Once
// written, a row's winner is never updated or deleted, even if the
// underlying game data were ever corrected later -- what you won is what
// you won.
async function mintSeasonAwardsIfNeeded(env, seasonId, computed) {
  const { count } = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM season_awards WHERE season_id = ?"
  ).bind(seasonId).first();
  if (count > 0) return false;

  // One row per winner; co-winners of a shared trophy carry the same runner-up.
  const inserts = computed.flatMap(c => c.winners.map(w => env.DB.prepare(`
    INSERT OR IGNORE INTO season_awards
      (season_id, achievement_id, player_id, value, display, runner_up_player_id, runner_up_value, runner_up_display)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    seasonId, c.id, w.playerId, w.value ?? null, w.display,
    c.runnerUp ? c.runnerUp.playerId : null,
    c.runnerUp ? c.runnerUp.value ?? null : null,
    c.runnerUp ? c.runnerUp.display : null,
  )));
  if (!inserts.length) return false;
  // A season that ended because the next league started was never marked
  // closed; do it in the same batch. Only the caller whose rows actually went
  // in gets true, so two first reads at once can't both announce it.
  const results = await env.DB.batch([
    ...inserts,
    env.DB.prepare("UPDATE seasons SET closed_at = ? WHERE id = ? AND closed_at IS NULL").bind(new Date().toISOString(), seasonId),
  ]);
  return results.slice(0, inserts.length).some(r => r.meta.changes > 0);
}

// Everything a season close needs, in one place: compute the context,
// every winner and runner-up, and mint them. Used by handleAchievements
// (lazy, on first read of a finished season) and handleSeasonClose (eager,
// at the moment of closing).
// Whichever of them really mints also posts the winners to Discord and starts
// the season's video, so both happen exactly once however the season ended:
// the Close the Season button, or the next league starting on playgroup.gg.
// Both are best-effort and never hold up the response; either can be redone
// by hand from the repo's Actions tab. (execCtx is the Workers
// ExecutionContext.)
async function computeAndMintSeason(env, seasonId, execCtx) {
  const minted = await env.DB.prepare("SELECT 1 FROM season_awards WHERE season_id = ? LIMIT 1").bind(seasonId).first();
  if (!minted) await backfillMissingEventStats(env, seasonId); // or the last game could be left out for good
  const achievementCtx = await gatherAchievementContext(env, seasonId);
  const computed = computeSeasonAchievements(achievementCtx);
  if (await mintSeasonAwardsIfNeeded(env, seasonId, computed)) {
    execCtx.waitUntil(requestSeasonVideo(env, seasonId).catch(err => {
      console.error(`season-video dispatch failed for season ${seasonId}:`, err);
    }));
    execCtx.waitUntil(announceSeasonWinners(env, seasonId, { achievementCtx, computed }).catch(err => {
      console.error(`Season winners announcement failed for season ${seasonId}:`, err);
    }));
  }
  return { achievementCtx, computed };
}

// season query param defaults to the most recent season (highest id) --
// there's only ever one season active at a time in practice, so "most
// recent" and "current" agree today; this just avoids the client having
// to know a season id up front for the common case.
//
// Winners stay hidden while a season is still being played -- only the
// title/description/emblem go out, `winner` comes back null for every
// achievement -- and get revealed once playgroup.gg's active league moves
// on to a new one. Same "nothing revealed before it should be" spirit as
// pod validation masking deck identity/power until a pod actually passes.
// A season is "active" if its own playgroup_league_id matches the
// currently active league; legacy seasons (migrated from the old
// spreadsheet, no playgroup_league_id at all) and any other past season
// never match, so their winners always show. If the live league check
// itself fails, this fails toward HIDDEN, not revealed -- wrongly hiding
// a finished season's winners for a moment is a much smaller cost than
// spoiling an in-progress one.
async function handleAchievements(request, env, session, ctx) {
  const url = new URL(request.url);
  const seasonParam = url.searchParams.get("season");

  const { results: seasons } = await env.DB.prepare("SELECT id, label, playgroup_league_id, closed_at FROM seasons ORDER BY id").all();
  if (seasons.length === 0) {
    return jsonResponse({ seasons: [], seasonId: null, seasonActive: false, achievements: [] }, 200, { "Cache-Control": "no-store" });
  }

  const seasonId = seasonParam ? Number(seasonParam) : seasons[seasons.length - 1].id;
  const seasonRow = seasons.find(s => s.id === seasonId);
  if (!seasonRow) {
    return jsonResponse({ error: `Unknown season ${seasonId}` }, 400);
  }

  let seasonActive = true;
  if (seasonRow.closed_at) {
    // Manually closed (see POST /seasons/close) -- stays inactive regardless
    // of what playgroup.gg's active league is or becomes, and regardless of
    // whether playgroup.gg is even reachable right now.
    seasonActive = false;
  } else {
    try {
      const activeLeague = await getActiveLeagueId(env);
      seasonActive = !!seasonRow.playgroup_league_id && String(activeLeague.id) === String(seasonRow.playgroup_league_id);
    } catch (err) {
      console.error("Failed to resolve active league for achievements reveal check:", err);
    }
  }

  let achievements;
  if (seasonActive) {
    achievements = ACHIEVEMENTS.map(a => ({ id: a.id, title: a.title, emblem: emblemUrl(a.emblem), description: a.description, winner: null, winners: [] }));
  } else {
    const { computed } = await computeAndMintSeason(env, seasonId, ctx);
    // What was minted is what shows, same as the Trophy Case: seasons minted
    // before ties were shared keep the one winner they recorded. Computed
    // winners only fill in achievements that season never minted.
    const { results: minted } = await env.DB.prepare(`
      SELECT sa.achievement_id, sa.player_id AS playerId, p.name, sa.value, sa.display
      FROM season_awards sa JOIN players p ON p.id = sa.player_id
      WHERE sa.season_id = ? ORDER BY p.name
    `).bind(seasonId).all();
    achievements = ACHIEVEMENTS.map((a, i) => {
      const locked = minted.filter(r => r.achievement_id === a.id).map(({ achievement_id, ...w }) => w);
      const winners = locked.length ? locked : computed[i].winners;
      // `winner` is for clients from before ties were shared.
      return { id: a.id, title: a.title, emblem: emblemUrl(a.emblem), description: a.description, winner: winners[0] || null, winners };
    });
  }

  return jsonResponse({
    seasons: seasons.map(({ id, label }) => ({ id, label })),
    seasonId,
    seasonActive,
    achievements,
  }, 200, { "Cache-Control": "no-store" });
}

// One player's full trophy history, aggregated across every closed
// season's minted season_awards rows -- distinct from GET /achievements,
// which only ever shows one season (live or minted) at a time. Includes
// every achievement id, not just the ones this player has won, so the
// client can render locked slots. `player` defaults to the caller's own
// id but is overridable to view anyone's case -- no extra permission
// check beyond the existing session requirement, matching every other
// stats view in this app (Player Win Rates, Games to Update) where any
// signed-in player can already see anyone's numbers. A player with no
// linked playgroup.gg account simply has no season_awards rows at all
// (that filter runs upstream, inside gatherAchievementContext, before
// minting ever sees their name) -- their case renders as all-locked with
// no extra filtering needed here.
//
// Per slot, on top of won/count/latest*: category (shelf), history (every
// season won), holders (distinct players who have ever won it -- rarity),
// runnerUp (locked slots only: the latest season this player finished
// second for it), status (new/defending/dethroned against the two most
// recent minted seasons, only once there are two), and pinned.
async function handleTrophyCase(request, env, session) {
  const url = new URL(request.url);
  const playerParam = url.searchParams.get("player");
  const playerId = playerParam ? Number(playerParam) : session.playerId;

  const [player, minted, pinsRes] = await Promise.all([
    env.DB.prepare("SELECT id, name FROM players WHERE id = ?").bind(playerId).first(),
    loadMintedAwards(env),
    env.DB.prepare("SELECT achievement_id FROM trophy_pins WHERE player_id = ? ORDER BY position").bind(playerId).all(),
  ]);
  if (!player) {
    return jsonResponse({ error: `Unknown player ${playerId}` }, 400);
  }

  const { mintedSeasons, rows } = minted;
  const pins = pinsRes.results.map(r => r.achievement_id).filter(id => ACHIEVEMENT_BY_ID.has(id));
  const pinned = new Set(pins);
  const statusTagsActive = mintedSeasons.length >= TROPHY_STATUS_MIN_MINTED_SEASONS;
  const latestSeasonId = mintedSeasons.length ? mintedSeasons[mintedSeasons.length - 1].id : null;
  const previousSeasonId = mintedSeasons.length >= 2 ? mintedSeasons[mintedSeasons.length - 2].id : null;

  // rows come back season-ascending, so each per-achievement list is too.
  const rowsByAchievement = new Map();
  for (const r of rows) {
    if (!rowsByAchievement.has(r.achievement_id)) rowsByAchievement.set(r.achievement_id, []);
    rowsByAchievement.get(r.achievement_id).push(r);
  }

  const slots = ACHIEVEMENTS.map(a => {
    const all = rowsByAchievement.get(a.id) || [];
    const mine = all.filter(r => r.player_id === player.id);
    const latest = mine[mine.length - 1];

    let status = null;
    if (statusTagsActive) {
      const wonLatest = mine.some(r => r.season_id === latestSeasonId);
      const wonPrevious = mine.some(r => r.season_id === previousSeasonId);
      const takenByOther = all.some(r => r.season_id === latestSeasonId && r.player_id !== player.id);
      if (wonLatest && wonPrevious) status = "defending";
      else if (wonLatest) status = "new";
      else if (wonPrevious && takenByOther) status = "dethroned";
    }

    let runnerUp = null;
    if (!mine.length) {
      const ru = [...all].reverse().find(r => r.runner_up_player_id === player.id);
      if (ru) {
        const winnerName = joinNames(all.filter(r => r.season_id === ru.season_id).map(r => r.winner_name));
        runnerUp = { seasonLabel: ru.season_label, display: ru.runner_up_display, winnerName, winnerDisplay: ru.display };
      }
    }

    return {
      id: a.id,
      title: a.title,
      description: a.description,
      emblem: emblemUrl(a.emblem),
      category: a.category,
      won: mine.length > 0,
      count: mine.length,
      latestSeasonLabel: latest ? latest.season_label : null,
      latestDisplay: latest ? latest.display : null,
      history: mine.map(r => ({
        seasonId: r.season_id,
        seasonLabel: r.season_label,
        display: r.display,
        sharedWith: all.filter(o => o.season_id === r.season_id && o.player_id !== player.id).map(o => o.winner_name),
      })),
      holders: new Set(all.map(r => r.player_id)).size,
      status,
      runnerUp,
      pinned: pinned.has(a.id),
    };
  });

  return jsonResponse({
    playerId: player.id,
    playerName: player.name,
    totalSlots: ACHIEVEMENTS.length,
    mintedSeasonCount: mintedSeasons.length,
    mintedSeasons,
    statusTagsActive,
    categories: ACHIEVEMENT_CATEGORIES,
    pins,
    slots,
  }, 200, { "Cache-Control": "no-store" });
}

// "A", "A and B", "A, B and C".
function joinNames(names) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// Every minted season_awards row (one per winner, so a shared trophy has
// several) with its season label and winner name, season-ascending. mintedSeasons is every season with any rows at all;
// rows is filtered to current achievements, so retired ids never reach the
// Trophy Case, rarity counts or the leaderboard.
async function loadMintedAwards(env) {
  const { results } = await env.DB.prepare(`
    SELECT sa.season_id, s.label AS season_label, sa.achievement_id, sa.player_id,
           w.name AS winner_name, sa.display, sa.runner_up_player_id, sa.runner_up_display
    FROM season_awards sa
    JOIN seasons s ON s.id = sa.season_id
    JOIN players w ON w.id = sa.player_id
    ORDER BY sa.season_id ASC, w.name ASC
  `).all();
  const seasonsById = new Map();
  for (const r of results) {
    if (!seasonsById.has(r.season_id)) seasonsById.set(r.season_id, { id: r.season_id, label: r.season_label });
  }
  return {
    mintedSeasons: [...seasonsById.values()],
    rows: results.filter(r => ACHIEVEMENT_BY_ID.has(r.achievement_id)),
  };
}

// GET /trophy-leaderboard -- "Most Decorated": every playgroup-linked
// player ranked by distinct current trophies held across all minted
// seasons, then total wins (repeats count), then name. Equal trophies and
// total wins share a rank (1, 2, 3, 3, 3, 6).
async function handleTrophyLeaderboard(env) {
  const [minted, playersRes] = await Promise.all([
    loadMintedAwards(env),
    env.DB.prepare("SELECT id, name FROM players WHERE playgroup_user_id IS NOT NULL AND active = 1 ORDER BY id").all(),
  ]);

  const countsByPlayer = new Map();
  for (const r of minted.rows) {
    if (!countsByPlayer.has(r.player_id)) countsByPlayer.set(r.player_id, new Map());
    const counts = countsByPlayer.get(r.player_id);
    counts.set(r.achievement_id, (counts.get(r.achievement_id) || 0) + 1);
  }

  const rows = playersRes.results
    .map(p => {
      const counts = countsByPlayer.get(p.id) || new Map();
      return {
        playerId: p.id,
        name: p.name,
        trophies: counts.size,
        totalWins: [...counts.values()].reduce((sum, n) => sum + n, 0),
        emblems: ACHIEVEMENTS.filter(a => counts.has(a.id))
          .map(a => ({ id: a.id, title: a.title, emblem: emblemUrl(a.emblem), count: counts.get(a.id) })),
      };
    })
    .sort((a, b) => b.trophies - a.trophies || b.totalWins - a.totalWins || a.name.localeCompare(b.name));

  rows.forEach((r, i) => {
    const prev = rows[i - 1];
    r.rank = prev && prev.trophies === r.trophies && prev.totalWins === r.totalWins ? prev.rank : i + 1;
  });

  return jsonResponse({
    totalSlots: ACHIEVEMENTS.length,
    mintedSeasonCount: minted.mintedSeasons.length,
    rows,
  }, 200, { "Cache-Control": "no-store" });
}

// POST /trophy-case/pins -- replaces the signed-in player's pinned
// trophies (shown next to their name on the Player Win Rates tab). This is
// the app's one own-player-only write: every other write endpoint edits
// shared pod data any member may fix, but pins are a personal choice, so
// this always writes session.playerId and ignores any player id in the
// body. Only trophies the caller has actually won can be pinned.
async function handleTrophyPinsWrite(request, env, session) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  const ids = payload ? payload.achievementIds : undefined;
  if (!Array.isArray(ids)) {
    return jsonResponse({ error: "achievementIds must be an array" }, 400);
  }
  if (ids.length > MAX_TROPHY_PINS) {
    return jsonResponse({ error: `You can pin up to ${MAX_TROPHY_PINS} trophies.` }, 400);
  }
  if (ids.some(id => typeof id !== "string" || !ACHIEVEMENT_BY_ID.has(id))) {
    return jsonResponse({ error: "Unknown trophy." }, 400);
  }
  if (new Set(ids).size !== ids.length) {
    return jsonResponse({ error: "Each trophy can only be pinned once." }, 400);
  }

  const playerId = session.playerId;
  if (ids.length) {
    const { results } = await env.DB.prepare(
      "SELECT DISTINCT achievement_id FROM season_awards WHERE player_id = ?"
    ).bind(playerId).all();
    const won = new Set(results.map(r => r.achievement_id));
    const notWon = ids.find(id => !won.has(id));
    if (notWon) {
      return jsonResponse({ error: `You haven't won ${ACHIEVEMENT_BY_ID.get(notWon).title} yet.` }, 403);
    }
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM trophy_pins WHERE player_id = ?").bind(playerId),
    ...ids.map((id, position) => env.DB.prepare(
      "INSERT INTO trophy_pins (player_id, achievement_id, position) VALUES (?, ?, ?)"
    ).bind(playerId, id, position)),
  ]);
  return jsonResponse({ ok: true, playerId, pins: ids }, 200);
}

// POST /achievements/backfill-runner-ups[?dryRun=true] -- fills the
// runner_up_* columns for rows minted before those columns existed (see
// schema.sql). Safe to rerun: only ever touches rows WHERE
// runner_up_player_id IS NULL, and never changes a winner. Before filling
// a row it recomputes the winner from today's data; if that no longer
// matches the stored winner (game data corrected since minting), the row
// is reported as winner-mismatch and skipped rather than guessed at. The
// runner-up always excludes every *stored* winner of that trophy.
async function handleRunnerUpBackfill(env, dryRun) {
  const { results } = await env.DB.prepare(
    "SELECT season_id, achievement_id, player_id, runner_up_player_id FROM season_awards ORDER BY season_id"
  ).all();

  const bySeason = new Map();
  for (const r of results) {
    if (!ACHIEVEMENT_BY_ID.has(r.achievement_id)) continue;
    if (!bySeason.has(r.season_id)) bySeason.set(r.season_id, []);
    bySeason.get(r.season_id).push(r);
  }

  const report = [];
  const updates = [];
  for (const [seasonId, seasonRows] of bySeason) {
    const pending = seasonRows.filter(r => r.runner_up_player_id === null);
    for (const r of seasonRows) {
      if (r.runner_up_player_id !== null) report.push({ seasonId, achievementId: r.achievement_id, status: "already-filled" });
    }
    if (!pending.length) continue;

    const achievementCtx = await gatherAchievementContext(env, seasonId);
    for (const r of pending) {
      const a = ACHIEVEMENT_BY_ID.get(r.achievement_id);
      const stored = seasonRows.filter(o => o.achievement_id === r.achievement_id).map(o => o.player_id);
      const recomputed = a.compute(achievementCtx);
      if (!recomputed || !stored.includes(recomputed.playerId)) {
        report.push({ seasonId, achievementId: r.achievement_id, status: "winner-mismatch" });
        continue;
      }
      const runnerUp = a.compute(stored.reduce(ctxWithoutPlayer, achievementCtx));
      if (!runnerUp) {
        report.push({ seasonId, achievementId: r.achievement_id, status: "no-runner-up" });
        continue;
      }
      report.push({ seasonId, achievementId: r.achievement_id, status: "filled", runnerUpName: runnerUp.name, runnerUpDisplay: runnerUp.display });
      updates.push(env.DB.prepare(`
        UPDATE season_awards SET runner_up_player_id = ?, runner_up_value = ?, runner_up_display = ?
        WHERE season_id = ? AND achievement_id = ? AND runner_up_player_id IS NULL
      `).bind(runnerUp.playerId, runnerUp.value ?? null, runnerUp.display, seasonId, r.achievement_id));
    }
  }

  if (!dryRun && updates.length) await env.DB.batch(updates);
  return jsonResponse({ dryRun, updated: dryRun ? 0 : updates.length, report }, 200);
}

// One-time (or safe-to-rerun) pass for games logged before
// game_event_stats existed -- every game with a known playgroup_game_id
// that has no stats row yet, oldest first, capped per call (see
// MAX_EVENT_STATS_BACKFILL_PER_RUN). `remaining: true` means call this
// again to pick up where it left off. computeAndStoreGameEventStats's own
// ON CONFLICT makes this idempotent, so a partial failure just means the
// next call retries whatever's still missing.
// `force=true` reprocesses every game with a playgroup_game_id regardless
// of whether it already has a game_event_stats row -- needed the first
// time a new column gets added to what computeAndStoreGameEventStats
// captures (self_rating/damage_taken/healing_received/ending_life/
// win_con/starting_player_id/shortest_turn_seconds all arrived after the
// initial backfill), since
// the default NOT EXISTS check would otherwise skip every game that
// already ran once. Safe either way: computeAndStoreGameEventStats's own
// ON CONFLICT DO UPDATE overwrites in place, never duplicates.
//
// Scoped to one season (?season=<id>, default the current one), so a
// forced rerun only ever touches that league's games. `after` is the last
// game id a forced run processed -- force has no "already done" check to
// page by, so the caller passes back the `nextAfter` it was given.
async function handleAchievementsBackfill(env, force, seasonParam, afterParam) {
  const seasonId = seasonParam ? Number(seasonParam) : await getCurrentSeasonId(env);
  if (!Number.isInteger(seasonId)) return jsonResponse({ error: "?season must be a season id" }, 400);
  const after = afterParam ? Number(afterParam) : 0;
  const { results: rows } = await env.DB.prepare(`
    SELECT g.id AS game_id, g.playgroup_game_id
    FROM games g
    WHERE g.season_id = ? AND g.playgroup_game_id IS NOT NULL AND g.id > ?
      ${force ? "" : "AND NOT EXISTS (SELECT 1 FROM game_event_stats s WHERE s.game_id = g.id)"}
    ORDER BY g.id
    LIMIT ?
  `).bind(seasonId, after, MAX_EVENT_STATS_BACKFILL_PER_RUN).all();

  let processed = 0;
  const errors = [];
  const eloCache = new Map();
  for (const row of rows) {
    try {
      await computeAndStoreGameEventStats(env, row.game_id, row.playgroup_game_id, eloCache);
      processed++;
    } catch (err) {
      errors.push({ gameId: row.game_id, error: String(err.message || err) });
    }
  }

  const remaining = rows.length === MAX_EVENT_STATS_BACKFILL_PER_RUN;
  return jsonResponse({
    seasonId, processed, remaining, errors,
    nextAfter: remaining ? rows[rows.length - 1].game_id : null,
  }, 200);
}

// Run just before a season's trophies are locked in at close: fetch event
// stats for any of its games that don't have them yet. POST /games computes
// those stats in ctx.waitUntil after it has already responded, so closing
// right after the last game could otherwise mint without that game.
// Same query as handleAchievementsBackfill, scoped to one season.
async function backfillMissingEventStats(env, seasonId) {
  const { results: rows } = await env.DB.prepare(`
    SELECT g.id AS game_id, g.playgroup_game_id
    FROM games g
    WHERE g.season_id = ? AND g.playgroup_game_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM game_event_stats s WHERE s.game_id = g.id)
    ORDER BY g.id
    LIMIT ?
  `).bind(seasonId, MAX_EVENT_STATS_BACKFILL_PER_RUN).all();
  for (const row of rows) {
    try {
      await computeAndStoreGameEventStats(env, row.game_id, row.playgroup_game_id);
    } catch (err) {
      console.error(`Event-stats backfill at season close failed for game ${row.game_id}:`, err);
    }
  }
}

// ---------- live table (the shared Set Up Pod) ----------
// One table for the whole playgroup that every signed-in phone reads and
// writes, so people seat themselves and pick their own decks on their own
// phones (see the gathering table in app.js). The server holds the deck
// picks and is the only place they're all visible: GET /table masks every
// seat per viewer (maskTable), and the power-spread check runs here
// (applyTableOp's "check") rather than on a phone, so no phone ever needs
// to be told anyone else's deck before the pod passes. Phones poll GET
// /table?v=<version> every few seconds; an unchanged table answers 204.

const TABLE_MAX_SEATS = 8;
// A table untouched this long reads as empty -- last night's pod shouldn't
// greet tonight's players. Same span as the app's old local pod save.
const TABLE_TTL_MS = 12 * 60 * 60 * 1000;
// Must match RANGE_TOLERANCE in app.js -- the max power spread in a pod.
const TABLE_RANGE_TOLERANCE = 1;
// Optimistic-lock retries when two phones write at the same moment.
const TABLE_WRITE_ATTEMPTS = 5;
// Per signed-in person rather than per IP (see the router): everyone at the
// table shares the venue's one Wi-Fi IP, and each phone polls every ~3s.
const TABLE_RATE_LIMIT_MAX_REQUESTS = 60;
const TABLE_OPS = new Set(["seat", "unseat", "pick", "check", "clear", "undo"]);

// A seat whose player picked their own deck (on their own phone) belongs to
// them: nobody else can re-pick it or take them off the table. A seat still
// waiting, or one someone filled in for a player without their phone, stays
// open -- and the seat's own player can always override a fill-in.
function isSelfSealed(seat) {
  return seat.deckId != null && seat.pickedBy === seat.playerId;
}

function emptyTableState() {
  return { seats: [], ceiling: null, revealed: false, stale: false, check: null, undo: null };
}

async function readTable(env) {
  const row = await env.DB.prepare("SELECT state, version, updated_at FROM live_table WHERE id = 1").first();
  if (!row) return { state: emptyTableState(), version: 0, exists: false };
  if (Date.now() - row.updated_at > TABLE_TTL_MS) {
    return { state: emptyTableState(), version: row.version, exists: true };
  }
  let state;
  try {
    state = { ...emptyTableState(), ...JSON.parse(row.state) };
  } catch {
    state = emptyTableState();
  }
  return { state, version: row.version, exists: true };
}

// Lands only if nobody else wrote since `read` -- returns the new version,
// or null on a lost race (the caller re-reads and re-applies its op).
async function writeTable(env, state, read) {
  const json = JSON.stringify(state);
  const now = Date.now();
  if (!read.exists) {
    const r = await env.DB.prepare(
      "INSERT OR IGNORE INTO live_table (id, state, version, updated_at) VALUES (1, ?, 1, ?)"
    ).bind(json, now).run();
    return r.meta.changes === 1 ? 1 : null;
  }
  const r = await env.DB.prepare(
    "UPDATE live_table SET state = ?, version = version + 1, updated_at = ? WHERE id = 1 AND version = ?"
  ).bind(json, now, read.version).run();
  return r.meta.changes === 1 ? read.version + 1 : null;
}

// A deck is visible to the seat's own player, to whoever picked it (filling
// in for someone without their phone), and to everyone once the pod has
// passed -- the same moment the single-phone flow revealed decks.
function maskTable(state, version, viewerId) {
  return {
    version,
    seats: state.seats.map(s => {
      const visible = state.revealed || s.playerId === viewerId || s.pickedBy === viewerId;
      return {
        playerId: s.playerId,
        sealed: s.deckId != null,
        deckId: visible ? s.deckId : null,
        pickedBy: s.pickedBy ?? null,
        outOfRange: !!s.outOfRange,
        repicked: !!s.repicked,
      };
    }),
    ceiling: state.ceiling,
    revealed: !!state.revealed,
    stale: !!state.stale,
    check: state.check,
  };
}

// A deck's power as the range check judges it: rounded to one decimal, the
// same way the app displays it (formatPower in app.js is toFixed(1)). The
// stored strengths carry the formula's full precision, so judging those
// directly flagged decks that read exactly 1.0 above the floor as
// "Over by 0.0" (e.g. 7.34 vs a 6.30 floor). Rounding through toFixed, not
// Math.round(x * 10) / 10, so half-way values land the same way the
// display rounds them. Must match rangePower in app.js.
function rangePower(power) {
  return typeof power === "number" ? Number(power.toFixed(1)) : power;
}

// The decks a table check or pick needs, with power worked out exactly the
// way /players does (applyPlaygroupBracket, applyBracketFloor, effectiveDeckPower), then rounded by rangePower, so the
// server's verdict always matches the numbers the app shows. `where` is a fixed fragment,
// never user input; only the bound values vary.
async function fetchTableDecks(env, where, binds) {
  const { results } = await env.DB.prepare(`
    SELECT d.id, d.player_id, d.archived, d.new_deck, d.bracket AS bracket_override, d.playgroup_bracket,
           (SELECT gr.bracket FROM game_results gr JOIN games g ON g.id = gr.game_id
            WHERE gr.deck_id = d.id ORDER BY g.id DESC LIMIT 1) AS last_logged_bracket,
           COALESCE(
             (SELECT gr.game_calculated_deck_strength
              FROM game_results gr JOIN games g ON g.id = gr.game_id
              WHERE gr.deck_id = d.id
              ORDER BY g.id DESC LIMIT 1),
             d.baseline_power
           ) AS computed_power
    FROM decks d WHERE ${where}
  `).bind(...binds).all();
  const checks = await readBracketChecks(env);
  return results.map(row => applyBracketFloor(applyPlaygroupBracket(row), checks.get(row.id))).map(d => ({
    id: d.id,
    bracketChecked: !!(checks.get(d.id) && checks.get(d.id).floor),
    playerId: d.player_id,
    archived: !!d.archived,
    newDeck: !!d.new_deck,
    power: rangePower(effectiveDeckPower(d)),
  }));
}

// Applies one operation to a copy of the table. Returns { error, status }
// for a refused op, { changed: false } for a no-op (seating someone already
// seated), or { changed: true, state, undoable }.
async function applyTableOp(env, read, body, viewerId) {
  const { state } = read;
  const next = structuredClone(state);
  next.undo = null;
  const nextVersion = read.exists ? read.version + 1 : 1;
  // A pod that changes after a check: hide the reveal again and flag the
  // old verdict as stale until someone re-checks.
  const podChanged = () => {
    if (next.check) next.stale = true;
    next.revealed = false;
  };
  const withUndo = () => {
    next.undo = { token: nextVersion, state: { ...state, undo: null } };
  };
  const seatIndex = Number.isInteger(body.playerId) ? next.seats.findIndex(s => s.playerId === body.playerId) : -1;

  switch (body.op) {
    case "seat": {
      if (!Number.isInteger(body.playerId)) return { error: "Missing player.", status: 400 };
      if (seatIndex >= 0) return { changed: false };
      if (next.seats.length >= TABLE_MAX_SEATS) return { error: `The table seats ${TABLE_MAX_SEATS}.`, status: 409 };
      // Same population as /players (computePlayersData): tracked players
      // with a playgroup.gg account.
      const player = await env.DB.prepare(
        "SELECT id FROM players WHERE id = ? AND playgroup_user_id IS NOT NULL AND active = 1"
      ).bind(body.playerId).first();
      if (!player) return { error: "That player isn't in the playgroup.", status: 400 };
      next.seats.push({ playerId: body.playerId, deckId: null, pickedBy: null, outOfRange: false, repicked: false });
      podChanged();
      return { changed: true, state: next };
    }

    case "unseat": {
      if (seatIndex < 0) return { changed: false };
      if (isSelfSealed(next.seats[seatIndex]) && viewerId !== next.seats[seatIndex].playerId) {
        return { error: "They locked in their own deck, so only they can leave the table.", status: 403 };
      }
      next.seats.splice(seatIndex, 1);
      podChanged();
      withUndo();
      return { changed: true, state: next, undoable: true };
    }

    case "pick": {
      if (seatIndex < 0) return { error: "That player isn't at the table.", status: 409 };
      if (!Number.isInteger(body.deckId)) return { error: "Missing deck.", status: 400 };
      const seat = next.seats[seatIndex];
      if (isSelfSealed(seat) && viewerId !== seat.playerId) {
        return { error: "They locked in their own deck, so only they can change it.", status: 403 };
      }
      const decks = (await fetchTableDecks(env, "d.player_id = ?", [seat.playerId])).filter(d => !d.archived);
      const deck = decks.find(d => d.id === body.deckId);
      if (!deck) return { error: "That deck isn't available.", status: 400 };
      // Same rule as decksAvailableForSlot in app.js: a seat flagged over
      // the range may only re-pick a deck that fits, unless it has none.
      if (seat.outOfRange && state.ceiling != null) {
        const fits = decks.filter(d => d.power <= state.ceiling);
        if (fits.length > 0 && !fits.some(d => d.id === deck.id)) {
          return { error: "That deck is over this pod's range.", status: 400 };
        }
      }
      if (seat.deckId === deck.id && seat.pickedBy === viewerId) return { changed: false };
      const deckChanged = seat.deckId !== deck.id;
      seat.deckId = deck.id;
      seat.pickedBy = viewerId;
      if (deckChanged) {
        if (seat.outOfRange) seat.repicked = true;
        podChanged();
      }
      return { changed: true, state: next };
    }

    case "check": {
      if (next.seats.length === 0 || next.seats.some(s => s.deckId == null)) {
        return { error: "Every seat needs a deck before checking.", status: 409 };
      }
      const ids = next.seats.map(s => s.deckId);
      const decks = await fetchTableDecks(env, `d.id IN (${ids.map(() => "?").join(",")})`, ids);
      const byId = new Map(decks.map(d => [d.id, d]));
      if (ids.some(id => !byId.has(id))) return { error: "A picked deck no longer exists. Pick again.", status: 409 };

      // Mirrors evaluatePod in app.js: new decks are exempt (their power is
      // an unconfirmed estimate), the weakest judged deck sets the floor,
      // and anything more than the tolerance above it is out of range.
      const judged = next.seats.map(s => byId.get(s.deckId)).filter(d => !d.newDeck);
      let floor = null;
      let ceiling = null;
      let spread = 0;
      if (judged.length > 0) {
        const powers = judged.map(d => d.power);
        floor = Math.min(...powers);
        ceiling = floor + TABLE_RANGE_TOLERANCE;
        spread = +(Math.max(...powers) - floor).toFixed(2);
      }
      const entries = next.seats.map(s => {
        const d = byId.get(s.deckId);
        const exempt = d.newDeck || floor === null;
        const compatible = exempt || d.power <= ceiling;
        s.outOfRange = !compatible;
        s.repicked = false;
        return {
          playerId: s.playerId,
          compatible,
          exempt,
          overBy: exempt ? 0 : +Math.max(0, d.power - ceiling).toFixed(2),
          // Distance above the floor, for the results gauge -- never the
          // raw power, the same thing the gauge already shows.
          rel: exempt ? null : +(d.power - floor).toFixed(2),
        };
      });
      const passed = spread <= TABLE_RANGE_TOLERANCE;
      next.ceiling = ceiling;
      next.revealed = passed;
      next.stale = false;
      next.check = {
        id: crypto.randomUUID(),
        passed,
        allExempt: judged.length === 0,
        spread,
        tolerance: TABLE_RANGE_TOLERANCE,
        exemptCount: next.seats.length - judged.length,
        // A count only: which decks these are would give away who's playing what.
        bracketUncheckedCount: next.seats.filter(s => !byId.get(s.deckId).bracketChecked).length,
        entries,
      };
      return { changed: true, state: next };
    }

    case "clear": {
      if (next.seats.length === 0 && !next.check) return { changed: false };
      const cleared = emptyTableState();
      Object.keys(next).forEach(k => delete next[k]);
      Object.assign(next, cleared);
      withUndo();
      return { changed: true, state: next, undoable: true };
    }

    case "undo": {
      // Only while nothing else has happened since the op being undone --
      // otherwise restoring the snapshot would wipe someone else's change.
      if (!state.undo || state.undo.token !== read.version || body.token !== read.version) {
        return { error: "Too late to undo. The table has changed since.", status: 409 };
      }
      const restored = { ...emptyTableState(), ...state.undo.state, undo: null };
      return { changed: true, state: restored };
    }
  }
  return { error: "Unknown table action.", status: 400 };
}

async function handleTableRead(request, env, session) {
  const url = new URL(request.url);
  const read = await readTable(env);
  if (url.searchParams.get("v") === String(read.version)) {
    return new Response(null, { status: 204, headers: { ...corsHeaders(), "Cache-Control": "no-store" } });
  }
  return jsonResponse(maskTable(read.state, read.version, session.playerId), 200, { "Cache-Control": "no-store" });
}

// Before the spread is judged: check any picked deck whose bracket check is
// missing or old. Picking already started one, so this is normally nothing.
// Waits only so long; a slow or failed check never stops the pod.
async function checkPickedBrackets(env, ctx) {
  const { state } = await readTable(env);
  const ids = state.seats.map(s => s.deckId).filter(id => id != null);
  if (!ids.length) return;
  const work = refreshBracketChecks(env, ids, BRACKET_CHECK_TABLE_MAX_AGE_HOURS)
    .catch(err => console.error(`bracket check before the spread failed: ${err.message}`));
  ctx.waitUntil(work);
  await Promise.race([work, new Promise(r => setTimeout(r, BRACKET_CHECK_TABLE_WAIT_MS))]);
}

async function handleTableWrite(request, env, ctx, session) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON." }, 400);
  }
  if (!body || !TABLE_OPS.has(body.op)) return jsonResponse({ error: "Unknown table action." }, 400);

  if (body.op === "check") await checkPickedBrackets(env, ctx);

  for (let attempt = 0; attempt < TABLE_WRITE_ATTEMPTS; attempt++) {
    const read = await readTable(env);
    const result = await applyTableOp(env, read, body, session.playerId);
    if (result.error) return jsonResponse({ error: result.error }, result.status || 400);
    if (!result.changed) return jsonResponse(maskTable(read.state, read.version, session.playerId), 200);
    const version = await writeTable(env, result.state, read);
    if (version !== null) {
      if (body.op === "pick") {
        ctx.waitUntil(refreshBracketChecks(env, [body.deckId], BRACKET_CHECK_PICK_MAX_AGE_HOURS)
          .catch(err => console.error(`bracket check on pick failed: ${err.message}`)));
      }
      const view = maskTable(result.state, version, session.playerId);
      if (result.undoable) view.undoToken = version;
      return jsonResponse(view, 200);
    }
  }
  return jsonResponse({ error: "The table was busy. Try again." }, 409);
}

// ---------- POST /players/active : admin-only roster switch ----------
// Hides (or brings back) a player across the whole app -- see the
// players.active comment in schema.sql. Their games are never touched.
// {playgroupUserId, active: true} is for a playgroup.gg member the app
// doesn't have yet: it adds them as a player (see addPlaygroupMember).
async function handlePlayerActiveWrite(request, env, session) {
  if (!(await isAdmin(env, session))) {
    return jsonResponse({ error: "Only the admin can change who's active." }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (body && Number.isInteger(body.playgroupUserId) && body.active === true) {
    return addPlaygroupMember(env, body.playgroupUserId);
  }
  if (!body || !Number.isInteger(body.playerId) || typeof body.active !== "boolean") {
    return jsonResponse({ error: "Payload must include playerId (integer) and active (boolean)" }, 400);
  }
  // Switching yourself off would lock the admin out of every player list,
  // including the one this switch lives in.
  if (body.playerId === session.playerId && !body.active) {
    return jsonResponse({ error: "You can't mark yourself inactive." }, 400);
  }
  const res = await env.DB.prepare("UPDATE players SET active = ? WHERE id = ?")
    .bind(body.active ? 1 : 0, body.playerId).run();
  if (!res.meta.changes) return jsonResponse({ error: `Unknown player: ${body.playerId}` }, 400);
  return jsonResponse({ ok: true, playerId: body.playerId, active: body.active });
}

// Adds a playgroup.gg member as an active player, with no decks yet --
// those come in through New Decks like any tracked player's.
// Membership and the name are read from playgroup.gg here, never taken from
// the request. Someone who got a player row in the meantime (imported from
// another phone, say) is just switched on.
async function addPlaygroupMember(env, userId) {
  const existing = await env.DB.prepare("SELECT id, name FROM players WHERE playgroup_user_id = ?").bind(userId).first();
  if (existing) {
    await env.DB.prepare("UPDATE players SET active = 1 WHERE id = ?").bind(existing.id).run();
    return jsonResponse({ ok: true, playerId: existing.id, name: existing.name, active: true });
  }
  let member;
  try {
    const res = await pgFetch(`/playgroups/${PLAYGROUP_ID}/members`, env);
    if (!res.ok) throw new Error(`playgroup members failed: HTTP ${res.status}`);
    member = (await res.json()).find(m => Number(m.user_id) === userId);
  } catch (err) {
    return jsonResponse({ error: "Couldn't check playgroup.gg's member list", detail: err.message }, 502);
  }
  if (!member) return jsonResponse({ error: "They're not in the pod on playgroup.gg." }, 400);
  // Both columns are UNIQUE. A match is some other player's row (usernames
  // get reused and renamed -- see schema.sql), so never link to it by guess.
  const clash = await env.DB.prepare("SELECT name FROM players WHERE name = ?1 OR playgroup_username = ?1").bind(member.username).first();
  if (clash) {
    return jsonResponse({ error: `"${member.username}" is already used by the player ${clash.name}.` }, 409);
  }
  const insert = await env.DB.prepare("INSERT INTO players (name, playgroup_username, playgroup_user_id, active) VALUES (?1, ?1, ?2, 1)")
    .bind(member.username, userId).run();
  return jsonResponse({ ok: true, playerId: insert.meta.last_row_id, name: member.username, active: true }, 201);
}

// ---------- GET/POST /proposals : Pod Proposals ----------
// House rules and ideas the pod votes on. Per the pod's Voting rule, a
// vote runs its full week and is decided only when it closes -- never early
// -- by the votes cast: more Yes than No adopts it, more No shelves it, and
// a tie waits for a team battle whose winner the admin records.
// settleProposals applies that on every read and after every write. An
// adopted rule proposal adds, changes or removes a house rule
// (applyProposalRuleChange), which publishPodRules then mirrors in
// #pod_rules. Non-anonymous proposals
// are voted on as polls in the Discord vote channel instead of in the app
// -- see "Pod Proposals in the Discord vote channel" below.

const PROPOSAL_VOTING_DAYS = 7;
const PROPOSAL_TITLE_MAX = 120;
const PROPOSAL_POINT_MAX = 200;
const PROPOSAL_POINTS_PER_SIDE_MAX = 8;
// Pros or cons the whole pod can pile onto one proposal after posting.
const PROPOSAL_ADDED_POINTS_MAX = 24;
const PROPOSAL_TRIAL_GAMES_MAX = 20;
// Shown wherever an inactive player's name would otherwise appear on a
// proposal (who posted it, who added a bullet) -- the rows stay, only the
// name is hidden.
const FORMER_PLAYER = "Former player";

function proposalMajority(activeCount) {
  return Math.floor(activeCount / 2) + 1;
}

const HOUSE_RULE_NAME_MAX = 40;
// A house rule's full text -- a rule proposal's In is the rule exactly as it
// will read in #pod_rules, so it can be longer than a bullet.
const HOUSE_RULE_TEXT_MAX = 1000;

// The statements that carry an adopted rule proposal into house_rules --
// run in the same batch that marks it adopted. Its In bullets become the
// rule's text. Nothing for an idea, or a proposal from before rule actions.
async function applyProposalRuleChange(env, p) {
  if (p.kind !== "rule" || !p.rule_action) return [];
  if (p.rule_action === "remove") {
    return [env.DB.prepare(`
      UPDATE house_rules SET status = 'removed', removed_by_proposal_id = ?, updated_at = datetime('now')
      WHERE id = ? AND status = 'active' AND locked = 0
    `).bind(p.id, p.rule_target_id)];
  }
  const { results } = await env.DB.prepare("SELECT text FROM proposal_points WHERE proposal_id = ? AND side = 'in' ORDER BY id")
    .bind(p.id).all();
  const text = results.map(r => r.text).join(" ");
  if (!text) return [];
  if (p.rule_action === "change") {
    return [env.DB.prepare(`
      UPDATE house_rules SET text = ?, changed_by_proposal_id = ?, updated_at = datetime('now')
      WHERE id = ? AND status = 'active' AND locked = 0
    `).bind(text, p.id, p.rule_target_id)];
  }
  return [env.DB.prepare(`
    INSERT INTO house_rules (name, text, position, added_by_proposal_id)
    SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ? FROM house_rules
  `).bind(p.rule_name, text, p.id)];
}

// Applies any transition that's now due and writes it back, so the state a
// client reads is always already settled. Returns the proposals with
// their (possibly new) status. An open vote is only decided once it has
// closed (the Voting rule: no ending early), by the votes cast; a tie
// stays open, flagged awaiting_team_battle, until the admin records the
// winner (settleProposalTeamBattle).
async function settleProposals(env, proposals, votesByProposal) {
  const nowSql = (await env.DB.prepare("SELECT datetime('now') AS now").first()).now;
  const updates = [];

  for (const p of proposals) {
    if (p.status === "open" && p.voting_closes_at <= nowSql) {
      const votes = votesByProposal.get(p.id) || [];
      const yes = votes.filter(v => v.vote === "yes").length;
      const no = votes.filter(v => v.vote === "no").length;
      if (yes > no) {
        p.status = "adopted";
        p.decided_at = nowSql;
        updates.push(env.DB.prepare(
          "UPDATE proposals SET status = 'adopted', decided_at = ? WHERE id = ? AND status = 'open'"
        ).bind(nowSql, p.id));
        updates.push(...await applyProposalRuleChange(env, p));
      } else if (no > yes || yes + no === 0) {
        p.status = "shelved";
        p.shelved_reason = no > yes ? "majority_no" : "expired";
        p.decided_at = nowSql;
        updates.push(env.DB.prepare(
          "UPDATE proposals SET status = 'shelved', shelved_reason = ?, decided_at = ? WHERE id = ? AND status = 'open'"
        ).bind(p.shelved_reason, nowSql, p.id));
      } else {
        p.awaiting_team_battle = true;
      }
    }
    if (p.status === "trial") {
      // Trials are off for now; one already running when that changed
      // still finishes the old way.
      const played = await env.DB.prepare("SELECT COUNT(*) AS n FROM games WHERE id > ?")
        .bind(p.trial_after_game_id || 0).first();
      p.trial_games_played = played ? played.n : 0;
      if (p.trial_games_played >= p.trial_games) {
        p.status = "adopted";
        p.decided_at = nowSql;
        updates.push(env.DB.prepare(
          "UPDATE proposals SET status = 'adopted', decided_at = ? WHERE id = ? AND status = 'trial'"
        ).bind(nowSql, p.id));
      }
    }
  }
  // One batch, so a proposal is never adopted without its rule change.
  // (discord_closed_at is cleared by settleProposalTeamBattle above so the
  // poll gets a second reply with the battle's result.)
  if (updates.length) await env.DB.batch(updates);
  return proposals;
}

async function computeProposalsData(env, session) {
  const [playersRes, proposalsRes, pointsRes, votesRes, admin, rulesRes] = await Promise.all([
    env.DB.prepare("SELECT id, name, active, playgroup_user_id FROM players").all(),
    env.DB.prepare("SELECT * FROM proposals ORDER BY id DESC").all(),
    env.DB.prepare("SELECT id, proposal_id, side, text, added_by_player_id FROM proposal_points ORDER BY id").all(),
    // While a vote is open only active members count -- a player marked
    // inactive mid-vote stops counting toward either side, and the majority
    // shrinks with them. Once decided, the final count is history and keeps
    // every vote that was cast (see countedVotes below).
    env.DB.prepare(`
      SELECT v.proposal_id, v.player_id, v.vote,
             (p.playgroup_user_id IS NOT NULL AND p.active = 1) AS is_member
      FROM proposal_votes v
      JOIN players p ON p.id = v.player_id
    `).all(),
    isAdmin(env, session),
    env.DB.prepare("SELECT id, name, text, locked, status FROM house_rules ORDER BY position, id").all(),
  ]);
  const ruleById = new Map(rulesRes.results.map(r => [r.id, r]));

  const playerById = new Map(playersRes.results.map(p => [p.id, p]));
  const members = playersRes.results.filter(p => p.active && p.playgroup_user_id != null);
  const majority = proposalMajority(members.length);
  const nameOf = id => {
    const p = playerById.get(id);
    return p && p.active ? p.name : FORMER_PLAYER;
  };

  const allVotesByProposal = new Map();
  const memberVotesByProposal = new Map();
  for (const v of votesRes.results) {
    if (!allVotesByProposal.has(v.proposal_id)) allVotesByProposal.set(v.proposal_id, []);
    allVotesByProposal.get(v.proposal_id).push(v);
    if (!v.is_member) continue;
    if (!memberVotesByProposal.has(v.proposal_id)) memberVotesByProposal.set(v.proposal_id, []);
    memberVotesByProposal.get(v.proposal_id).push(v);
  }
  const countedVotes = p => (p.status === "open" ? memberVotesByProposal : allVotesByProposal).get(p.id) || [];
  const pointsByProposal = new Map();
  for (const pt of pointsRes.results) {
    if (!pointsByProposal.has(pt.proposal_id)) pointsByProposal.set(pt.proposal_id, { out: [], in: [], pro: [], con: [] });
    pointsByProposal.get(pt.proposal_id)[pt.side].push({ id: pt.id, text: pt.text, addedBy: nameOf(pt.added_by_player_id) });
  }

  const settled = await settleProposals(env, proposalsRes.results, memberVotesByProposal);
  const myId = session ? session.playerId : null;

  const proposals = settled.map(p => {
    const votes = countedVotes(p);
    const yes = votes.filter(v => v.vote === "yes").length;
    const no = votes.filter(v => v.vote === "no").length;
    const mine = votes.find(v => v.player_id === myId);
    return {
      id: p.id,
      kind: p.kind,
      title: p.title,
      appliesTo: p.applies_to,
      anonymous: !!p.anonymous,
      status: p.status,
      shelvedReason: p.shelved_reason,
      proposedBy: { id: p.proposed_by_player_id, name: nameOf(p.proposed_by_player_id) },
      createdAt: p.created_at,
      votingClosesAt: p.voting_closes_at,
      decidedAt: p.decided_at,
      trialGames: p.trial_games,
      trialGamesPlayed: p.trial_games_played ?? null,
      reopenCount: p.reopen_count,
      points: pointsByProposal.get(p.id) || { out: [], in: [], pro: [], con: [] },
      tally: { yes, no, waiting: p.status === "open" ? Math.max(0, members.length - yes - no) : 0 },
      myVote: mine ? mine.vote : null,
      // Anonymous proposals never send who voted which way -- not even
      // to the admin. The viewer still gets their own vote (myVote).
      // Open: one entry per active member, voted or not. Decided: just the
      // votes that were cast, with an inactive voter's name hidden.
      voters: p.anonymous ? null : p.status === "open"
        ? members.map(m => {
          const v = votes.find(x => x.player_id === m.id);
          return { playerId: m.id, name: m.name, vote: v ? v.vote : null };
        })
        : votes.map(v => ({ playerId: v.player_id, name: nameOf(v.player_id), vote: v.vote })),
      canReopen: p.status === "shelved" && (p.proposed_by_player_id === myId || admin),
      // Set when this proposal is voted on in the Discord poll at this
      // link rather than in the app (votes then arrive via
      // syncProposalPolls).
      discordUrl: p.discord_url || null,
      discordSyncedAt: p.discord_url ? p.discord_synced_at : null,
      // What it does to the house rules if it passes.
      ruleAction: p.rule_action || null,
      ruleName: p.rule_action === "add" ? p.rule_name
        : p.rule_target_id && ruleById.has(p.rule_target_id) ? ruleById.get(p.rule_target_id).name : null,
      // Closed tied: waiting for the admin to record the team battle.
      awaitingTeamBattle: !!p.awaiting_team_battle,
      tieWinner: p.tie_winner || null,
    };
  });

  return {
    generated_at: new Date().toISOString(),
    activeCount: members.length,
    majority,
    isAdmin: admin,
    proposals,
    // For the New proposal form's "Change / Remove which rule?" picker.
    houseRules: rulesRes.results.filter(r => r.status === "active").map(r => ({ id: r.id, name: r.name, text: r.text, locked: !!r.locked })),
  };
}

async function handleProposalsRead(env, ctx, session) {
  // Fresh votes from the Discord polls first (at most once a minute per
  // poll), so the board read right after is current.
  try {
    await syncProposalPolls(env, { minAgeSeconds: PROPOSAL_POLL_SYNC_MIN_AGE_SECONDS });
  } catch (err) {
    console.error(`proposal poll sync failed: ${err.message}`);
  }
  let data;
  try {
    data = await computeProposalsData(env, session);
  } catch (err) {
    return jsonResponse({ error: "Failed to read proposals from D1", detail: err.message }, 500);
  }
  ctx.waitUntil(closeDecidedProposalPolls(env).catch(err => console.error(`closing proposal polls failed: ${err.message}`)));
  return jsonResponse(data, 200, { "Cache-Control": "no-store" });
}

function cleanProposalText(value, max) {
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/\s+/g, " ");
  return text && text.length <= max ? text : null;
}

// A list of bullet strings, each cleaned. Returns null if any entry is
// invalid, so a bad bullet is an error rather than silently dropped.
function cleanProposalPoints(list, max = PROPOSAL_POINT_MAX) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > PROPOSAL_POINTS_PER_SIDE_MAX) return null;
  const out = [];
  for (const item of list) {
    const text = cleanProposalText(item, max);
    if (!text) return null;
    out.push(text);
  }
  return out;
}

async function handleProposalsWrite(request, env, ctx, session, pathname) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (!body || typeof body !== "object") return jsonResponse({ error: "Invalid JSON" }, 400);
  if (!(await isActiveMember(env, session.playerId))) {
    return jsonResponse({ error: "Only active players can post or vote on proposals." }, 403);
  }

  let result;
  try {
    if (pathname === "/proposals") result = await createProposal(env, session, body);
    else if (pathname === "/proposals/vote") result = await voteOnProposal(env, session, body);
    else if (pathname === "/proposals/points") result = await addProposalPoint(env, session, body);
    else if (pathname === "/proposals/reopen") result = await reopenProposal(env, session, body);
    else if (pathname === "/proposals/trial") result = await setProposalTrialGames(env, session, body);
    else if (pathname === "/proposals/team-battle") result = await settleProposalTeamBattle(env, session, body);
    else if (pathname === "/proposals/house-rule") result = await editHouseRuleWording(env, session, body);
    else return new Response("Not found", { status: 404, headers: corsHeaders() });
  } catch (err) {
    return jsonResponse({ error: "Failed to save the proposal", detail: err.message }, 500);
  }
  if (result && result.error) return jsonResponse({ error: result.error }, result.status || 400);

  // A new or reopened proposal goes to Discord before answering, so the
  // board below already carries its poll link.
  if (result && result.announce) await postProposalToDiscord(env, result.announce);

  // Every write answers with the whole settled board, so the client never
  // has to guess what a vote just decided.
  const data = await computeProposalsData(env, session);
  ctx.waitUntil(closeDecidedProposalPolls(env).catch(err => console.error(`closing proposal polls failed: ${err.message}`)));
  return jsonResponse(data, 200);
}

async function createProposal(env, session, body) {
  if (body.kind !== "rule" && body.kind !== "idea") return { error: "kind must be 'rule' or 'idea'." };
  const title = cleanProposalText(body.title, PROPOSAL_TITLE_MAX);
  if (!title) return { error: `Give it a title (up to ${PROPOSAL_TITLE_MAX} characters).` };
  const appliesTo = body.appliesTo == null || body.appliesTo === "" ? null : cleanProposalText(body.appliesTo, 60);
  if (body.appliesTo && !appliesTo) return { error: "\"Applies to\" is too long." };

  const sides = {};
  for (const side of ["out", "in", "pro", "con"]) {
    // A rule's In is the rule as it will read in #pod_rules (one entry,
    // up to a whole rule's length); everything else is a short bullet.
    const ruleText = body.kind === "rule" && side === "in";
    sides[side] = cleanProposalPoints(body[side], ruleText ? HOUSE_RULE_TEXT_MAX : PROPOSAL_POINT_MAX);
    if (!sides[side]) {
      return { error: ruleText
        ? `The rule's text can be up to ${HOUSE_RULE_TEXT_MAX} characters.`
        : `Each bullet needs text, up to ${PROPOSAL_POINT_MAX} characters, and at most ${PROPOSAL_POINTS_PER_SIDE_MAX} per list.` };
    }
  }
  // A rule proposal says which house rule it adds, changes or removes, so
  // passing it can update #pod_rules. Out is the rule as it stands: for a
  // change or removal it's filled in here from the rule itself.
  let rule = { action: null, targetId: null, name: null };
  if (body.kind === "rule") {
    const action = body.ruleAction;
    if (action !== "add" && action !== "change" && action !== "remove") {
      return { error: "Say whether this adds a new rule, changes one, or removes one. (Refresh the app if you don't see that choice.)" };
    }
    if (action === "add") {
      const name = cleanProposalText(body.ruleName, HOUSE_RULE_NAME_MAX);
      if (!name) return { error: `Give the new rule a short name (up to ${HOUSE_RULE_NAME_MAX} characters), like "Scooping".` };
      const taken = await env.DB.prepare("SELECT 1 FROM house_rules WHERE status = 'active' AND lower(name) = lower(?)").bind(name).first();
      if (taken) return { error: `There's already a rule called "${name}".` };
      if (!sides.in.length) return { error: "Write the new rule as at least one In bullet." };
      rule = { action, targetId: null, name };
    } else {
      const target = Number.isInteger(body.ruleTargetId)
        ? await env.DB.prepare("SELECT * FROM house_rules WHERE id = ? AND status = 'active'").bind(body.ruleTargetId).first()
        : null;
      if (!target) return { error: "Pick the rule this changes or removes." };
      if (target.locked) return { error: `${target.name} can't be voted on.` };
      if (action === "change" && !sides.in.length) return { error: "Write the changed rule as at least one In bullet." };
      if (action === "remove") sides.in = [];
      sides.out = [target.text];
      rule = { action, targetId: target.id, name: null };
    }
  }
  if (body.kind === "idea" && !sides.pro.length && !sides.con.length) {
    return { error: "An idea needs at least one pro or con." };
  }

  const insert = await env.DB.prepare(`
    INSERT INTO proposals (kind, title, applies_to, anonymous, proposed_by_player_id, voting_closes_at, rule_action, rule_target_id, rule_name)
    VALUES (?, ?, ?, ?, ?, datetime('now', '+${PROPOSAL_VOTING_DAYS} days'), ?, ?, ?)
  `).bind(body.kind, title, appliesTo, body.anonymous ? 1 : 0, session.playerId, rule.action, rule.targetId, rule.name).run();
  const proposalId = insert.meta.last_row_id;

  const stmts = [];
  for (const side of ["out", "in", "pro", "con"]) {
    for (const text of sides[side]) {
      stmts.push(env.DB.prepare("INSERT INTO proposal_points (proposal_id, side, text, added_by_player_id) VALUES (?, ?, ?, ?)")
        .bind(proposalId, side, text, session.playerId));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { ok: true, announce: proposalId };
}

async function loadProposal(env, id) {
  if (!Number.isInteger(id)) return null;
  return env.DB.prepare("SELECT * FROM proposals WHERE id = ?").bind(id).first();
}

async function voteOnProposal(env, session, body) {
  const p = await loadProposal(env, body.proposalId);
  if (!p) return { error: "That proposal doesn't exist.", status: 404 };
  if (p.status !== "open" || p.voting_closes_at <= (await env.DB.prepare("SELECT datetime('now') AS now").first()).now) {
    return { error: "Voting on this proposal has closed.", status: 409 };
  }
  if (p.discord_message_id) {
    return { error: "This one is voted on in Discord -- use the poll in the vote channel.", status: 409 };
  }
  // vote: null takes a vote back.
  if (body.vote === null) {
    await env.DB.prepare("DELETE FROM proposal_votes WHERE proposal_id = ? AND player_id = ?")
      .bind(p.id, session.playerId).run();
    return { ok: true };
  }
  if (body.vote !== "yes" && body.vote !== "no") return { error: "vote must be 'yes', 'no' or null." };
  await env.DB.prepare(`
    INSERT INTO proposal_votes (proposal_id, player_id, vote) VALUES (?, ?, ?)
    ON CONFLICT (proposal_id, player_id) DO UPDATE SET vote = excluded.vote, voted_at = datetime('now')
  `).bind(p.id, session.playerId, body.vote).run();
  return { ok: true };
}

async function addProposalPoint(env, session, body) {
  const p = await loadProposal(env, body.proposalId);
  if (!p) return { error: "That proposal doesn't exist.", status: 404 };
  if (p.status !== "open") return { error: "Pros and cons can only be added while voting is open.", status: 409 };
  // Out/In are the rule being voted on, so only pros and cons can be added
  // after posting -- the rule itself can't change under people's votes.
  if (body.side !== "pro" && body.side !== "con") return { error: "Only pros and cons can be added after posting." };
  const text = cleanProposalText(body.text, PROPOSAL_POINT_MAX);
  if (!text) return { error: `A bullet needs text, up to ${PROPOSAL_POINT_MAX} characters.` };
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM proposal_points WHERE proposal_id = ? AND side = ?")
    .bind(p.id, body.side).first();
  if (count.n >= PROPOSAL_ADDED_POINTS_MAX) return { error: "This list is full." };
  await env.DB.prepare("INSERT INTO proposal_points (proposal_id, side, text, added_by_player_id) VALUES (?, ?, ?, ?)")
    .bind(p.id, body.side, text, session.playerId).run();
  return { ok: true };
}

// A shelved proposal gets a fresh vote: votes cleared, bullets kept, another
// 7 days. Only whoever posted it, or the admin, so one person can't keep
// reopening someone else's rejected idea.
async function reopenProposal(env, session, body) {
  const p = await loadProposal(env, body.proposalId);
  if (!p) return { error: "That proposal doesn't exist.", status: 404 };
  if (p.status !== "shelved") return { error: "Only a shelved proposal can be reopened.", status: 409 };
  if (p.proposed_by_player_id !== session.playerId && !(await isAdmin(env, session))) {
    return { error: "Only the person who posted it, or the admin, can reopen it.", status: 403 };
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM proposal_votes WHERE proposal_id = ?").bind(p.id),
    env.DB.prepare("DELETE FROM proposal_reminders WHERE proposal_id = ?").bind(p.id),
    env.DB.prepare(`
      UPDATE proposals SET status = 'open', shelved_reason = NULL, decided_at = NULL,
        trial_after_game_id = NULL, reopen_count = reopen_count + 1,
        voting_closes_at = datetime('now', '+${PROPOSAL_VOTING_DAYS} days'),
        discord_channel_id = NULL, discord_message_id = NULL, discord_url = NULL,
        discord_synced_at = NULL, discord_closed_at = NULL, tie_winner = NULL
      WHERE id = ?
    `).bind(p.id),
  ]);
  // A Discord poll can't be restarted, so a reopened vote gets a new one.
  return { ok: true, announce: p.id };
}

// A vote that closed tied is settled by a team battle (the Voting rule);
// the admin records which side won, which decides it exactly as a Yes or
// No majority would have.
async function settleProposalTeamBattle(env, session, body) {
  if (!(await isAdmin(env, session))) return { error: "Only the admin can record a team battle.", status: 403 };
  if (body.winner !== "yes" && body.winner !== "no") return { error: "winner must be 'yes' or 'no'." };
  const p = await loadProposal(env, body.proposalId);
  if (!p) return { error: "That proposal doesn't exist.", status: 404 };
  const data = await computeProposalsData(env, session);
  const settled = data.proposals.find(x => x.id === p.id);
  if (!settled || !settled.awaitingTeamBattle) return { error: "That vote isn't waiting on a team battle.", status: 409 };
  const nowSql = (await env.DB.prepare("SELECT datetime('now') AS now").first()).now;
  const stmts = body.winner === "yes"
    ? [env.DB.prepare("UPDATE proposals SET status = 'adopted', decided_at = ?, tie_winner = 'yes', discord_closed_at = NULL WHERE id = ? AND status = 'open'").bind(nowSql, p.id),
      ...await applyProposalRuleChange(env, p)]
    : [env.DB.prepare("UPDATE proposals SET status = 'shelved', shelved_reason = 'majority_no', decided_at = ?, tie_winner = 'no', discord_closed_at = NULL WHERE id = ? AND status = 'open'").bind(nowSql, p.id)];
  await env.DB.batch(stmts);
  return { ok: true };
}

// Admin only: tidy a house rule's name or wording without a vote -- for
// grammar and style, so a rule that passed reads like the others.
// publishPodRules edits its #pod_rules message on the next cron tick.
async function editHouseRuleWording(env, session, body) {
  if (!(await isAdmin(env, session))) return { error: "Only the admin can edit a rule's wording.", status: 403 };
  const rule = Number.isInteger(body.ruleId)
    ? await env.DB.prepare("SELECT * FROM house_rules WHERE id = ? AND status = 'active'").bind(body.ruleId).first()
    : null;
  if (!rule) return { error: "That rule doesn't exist.", status: 404 };
  const name = cleanProposalText(body.name, HOUSE_RULE_NAME_MAX);
  if (!name) return { error: `A rule needs a short name, up to ${HOUSE_RULE_NAME_MAX} characters.` };
  const text = cleanProposalText(body.text, HOUSE_RULE_TEXT_MAX);
  if (!text) return { error: `A rule needs its text, up to ${HOUSE_RULE_TEXT_MAX} characters.` };
  const taken = await env.DB.prepare("SELECT 1 FROM house_rules WHERE status = 'active' AND id != ? AND lower(name) = lower(?)")
    .bind(rule.id, name).first();
  if (taken) return { error: `There's already a rule called "${name}".` };
  await env.DB.prepare("UPDATE house_rules SET name = ?, text = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(name, text, rule.id).run();
  return { ok: true };
}

async function setProposalTrialGames(env, session, body) {
  if (!(await isAdmin(env, session))) return { error: "Only the admin can set a trial's length.", status: 403 };
  const p = await loadProposal(env, body.proposalId);
  if (!p) return { error: "That proposal doesn't exist.", status: 404 };
  if (p.status !== "open" && p.status !== "trial") return { error: "This proposal is already decided.", status: 409 };
  if (!Number.isInteger(body.trialGames) || body.trialGames < 1 || body.trialGames > PROPOSAL_TRIAL_GAMES_MAX) {
    return { error: `Trial length must be 1 to ${PROPOSAL_TRIAL_GAMES_MAX} games.` };
  }
  await env.DB.prepare("UPDATE proposals SET trial_games = ? WHERE id = ?").bind(body.trialGames, p.id).run();
  return { ok: true };
}

// ---------- Pod Proposals in the Discord vote channel ----------
// Every non-anonymous proposal is posted as a native Discord poll in the
// vote channel, through archidekt-trading-app's Tonk Tonk bot (its
// /api/internal/pod-vote/* routes, guarded by POD_VOTE_KEY in
// X-Pod-Vote-Key -- this Worker never holds a bot token). Discord is then
// the only place that proposal is voted on: no API lets the app cast a poll
// vote for someone, so voting in two places would mean two tallies.
// syncProposalPolls copies the poll's voters into proposal_votes (matched
// by players.discord_user_id), so settleProposals decides it exactly as
// before, and closeDecidedProposalPolls ends the poll and posts the result
// under it once it's decided. Anonymous proposals never get a poll -- a
// Discord poll shows who voted -- and keep voting in the app.
//
// Every active member is DMed about each new vote either way.
//
// Off until POD_VOTE_KEY is set: without it nothing is posted and every
// proposal votes in the app, as before. A proposal whose poll couldn't be
// posted also stays app-voted.

const POD_VOTE_TIMEOUT_MS = 20000;
// How stale a poll's synced votes may be before a GET /proposals re-reads
// them. The 5-minute cron catches up the rest.
const PROPOSAL_POLL_SYNC_MIN_AGE_SECONDS = 60;
const DISCORD_MESSAGE_MAX = 2000;

async function podVoteCall(env, route, body) {
  const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/pod-vote/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pod-Vote-Key": env.POD_VOTE_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(POD_VOTE_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`pod-vote/${route} failed: HTTP ${res.status} ${data.error || ""}`.trim());
    err.status = res.status;
    err.gone = !!data.gone;
    throw err;
  }
  return data;
}

// "2026-11-29 18:04:11" (SQLite datetime('now'), UTC) -> ms.
function sqlTimeMs(s) {
  return Date.parse(String(s).replace(" ", "T") + "Z");
}

// Active members -- the people whose votes count -- with their Discord ids.
async function proposalMembers(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, name, discord_user_id FROM players WHERE active = 1 AND playgroup_user_id IS NOT NULL"
  ).all();
  return results;
}

// The text above the poll. Only what's being voted on: a rule's Out -> In,
// or just the title for an idea -- pros and cons stay in the app. Bullets
// that don't fit Discord's 2000 characters are left for the app link.
function formatProposalPollMessage({ proposal, points, proposerName, targetName }) {
  const closesUnix = Math.floor(sqlTimeMs(proposal.voting_closes_at) / 1000);
  const action = proposal.kind !== "rule" ? "Idea"
    : proposal.rule_action === "add" ? `New rule: **${proposal.rule_name}**`
    : proposal.rule_action === "change" ? `Changes the **${targetName}** rule`
    : proposal.rule_action === "remove" ? `Removes the **${targetName}** rule`
    : "Rule change";
  const head = [
    `📜 **Pod proposal #${proposal.id}** · ${action}` + (proposal.applies_to ? ` · applies to ${proposal.applies_to}` : ""),
  ];
  const tail = [
    `Proposed by ${proposerName}. Voting closes <t:${closesUnix}:F> (<t:${closesUnix}:R>) and can't end early; change your vote any time before then.`,
    `When it closes, more Yes than No passes it and a tie goes to a team battle. Only votes from players linked in the pod app count.`,
    `Details: <${APP_URL}>`,
  ];
  const body = [];
  if (proposal.kind === "rule") {
    for (const [side, label] of [["out", "Out"], ["in", "In"]]) {
      const list = points.filter(pt => pt.side === side);
      if (!list.length) continue;
      body.push(`**${label}:**`);
      for (const pt of list) body.push(`• ${pt.text}`);
    }
  }
  const join = lines => lines.join("\n");
  let text = join([...head, ...body, "", ...tail]);
  while (text.length > DISCORD_MESSAGE_MAX && body.length) {
    body.pop();
    text = join([...head, ...body, "• …the rest is in the app", "", ...tail]);
  }
  return text.slice(0, DISCORD_MESSAGE_MAX);
}

// Everything postProposalToDiscord would send, without sending it -- shared
// with GET /debug/proposal-discord, so the exact text can be checked before
// anything goes to the real channel.
async function buildProposalDiscordPost(env, proposalId) {
  const proposal = await env.DB.prepare("SELECT * FROM proposals WHERE id = ?").bind(proposalId).first();
  if (!proposal) return null;
  const [pointsRes, proposer, members, target] = await Promise.all([
    env.DB.prepare("SELECT side, text FROM proposal_points WHERE proposal_id = ? ORDER BY id").bind(proposalId).all(),
    env.DB.prepare("SELECT name FROM players WHERE id = ?").bind(proposal.proposed_by_player_id).first(),
    proposalMembers(env),
    proposal.rule_target_id ? env.DB.prepare("SELECT name FROM house_rules WHERE id = ?").bind(proposal.rule_target_id).first() : null,
  ]);
  const hoursLeft = Math.ceil((sqlTimeMs(proposal.voting_closes_at) - Date.now()) / 3600000);
  return {
    proposal,
    poll: proposal.anonymous ? null : {
      question: proposal.title,
      content: formatProposalPollMessage({
        proposal,
        points: pointsRes.results,
        proposerName: proposer ? proposer.name : FORMER_PLAYER,
        targetName: target ? target.name : null,
      }),
      durationHours: Math.min(768, Math.max(1, hoursLeft)),
    },
    closesAtUnix: Math.floor(sqlTimeMs(proposal.voting_closes_at) / 1000),
    members,
  };
}

// Posts a just-created (or just-reopened) proposal's poll and DMs every
// active member. Never throws: a proposal is saved whether or not Discord
// works, and one whose poll didn't post just keeps voting in the app.
async function postProposalToDiscord(env, proposalId) {
  if (!env.POD_VOTE_KEY) return;
  let post;
  try {
    post = await buildProposalDiscordPost(env, proposalId);
    if (!post || post.proposal.status !== "open") return;
  } catch (err) {
    console.error(`proposal ${proposalId}: building the Discord post failed: ${err.message}`);
    return;
  }

  let voteUrl = APP_URL;
  if (post.poll) {
    try {
      const posted = await podVoteCall(env, "create", post.poll);
      await env.DB.prepare(`
        UPDATE proposals SET discord_channel_id = ?, discord_message_id = ?, discord_url = ?,
          discord_synced_at = datetime('now'), discord_closed_at = NULL
        WHERE id = ?
      `).bind(posted.channelId, posted.messageId, posted.jumpUrl, proposalId).run();
      voteUrl = posted.jumpUrl;
    } catch (err) {
      // No poll means no Discord DM either -- the DM would point at a vote
      // that doesn't exist. It's voted in the app like an anonymous one.
      console.error(`proposal ${proposalId}: posting the poll failed, voting stays in the app: ${err.message}`);
      return;
    }
  }

  const reachable = post.members.filter(m => m.discord_user_id);
  if (!reachable.length) return;
  try {
    const result = await podVoteCall(env, "notify", {
      discordIds: reachable.map(m => m.discord_user_id),
      title: post.proposal.title,
      voteUrl,
      closesAtUnix: post.closesAtUnix,
      inDiscord: !!post.poll,
    });
    const failed = new Map((result.failed || []).map(f => [f.discordId, f.error]));
    const sent = new Set(result.sent || []);
    const stmts = [env.DB.prepare("DELETE FROM proposal_notifications WHERE proposal_id = ?").bind(proposalId)];
    for (const m of reachable) {
      if (!sent.has(m.discord_user_id) && !failed.has(m.discord_user_id)) continue;
      stmts.push(env.DB.prepare("INSERT INTO proposal_notifications (proposal_id, player_id, status, error) VALUES (?, ?, ?, ?)")
        .bind(proposalId, m.id, sent.has(m.discord_user_id) ? "sent" : "failed", failed.get(m.discord_user_id) || null));
    }
    await env.DB.batch(stmts);
  } catch (err) {
    console.error(`proposal ${proposalId}: DMs failed: ${err.message}`);
  }
}

// Copies each open poll's voters into proposal_votes. Discord is the only
// place a polled proposal is voted on, so its votes become exactly the
// poll's: a vote taken back in Discord is removed here too. Voters with no
// linked player are skipped -- they show in Discord's count but not the
// app's. Only rows that changed are written. minAgeSeconds skips polls
// synced more recently than that.
async function syncProposalPolls(env, { minAgeSeconds = 0, onlyId = null } = {}) {
  if (!env.POD_VOTE_KEY) return 0;
  const { results: polls } = await env.DB.prepare(`
    SELECT id, discord_message_id FROM proposals
    WHERE status = 'open' AND discord_message_id IS NOT NULL AND discord_closed_at IS NULL
      AND (discord_synced_at IS NULL OR discord_synced_at <= datetime('now', ?))
      AND (? IS NULL OR id = ?)
  `).bind(`-${minAgeSeconds} seconds`, onlyId, onlyId).all();
  if (!polls.length) return 0;

  const { results: linked } = await env.DB.prepare(
    "SELECT id, discord_user_id FROM players WHERE discord_user_id IS NOT NULL"
  ).all();
  const playerByDiscord = new Map(linked.map(p => [p.discord_user_id, p.id]));

  let synced = 0;
  for (const poll of polls) {
    let voters;
    try {
      voters = await podVoteCall(env, "voters", { messageId: poll.discord_message_id });
    } catch (err) {
      console.error(`proposal ${poll.id}: reading the poll failed: ${err.message}`);
      // A deleted poll message can't be read again; stop retrying it every
      // few minutes, but keep its last votes.
      if (err.gone) {
        await env.DB.prepare("UPDATE proposals SET discord_synced_at = datetime('now') WHERE id = ?").bind(poll.id).run();
      }
      continue;
    }
    const want = new Map();
    for (const vote of ["yes", "no"]) {
      for (const discordId of voters[vote] || []) {
        const playerId = playerByDiscord.get(discordId);
        if (playerId) want.set(playerId, vote);
      }
    }
    const { results: have } = await env.DB.prepare("SELECT player_id, vote FROM proposal_votes WHERE proposal_id = ?")
      .bind(poll.id).all();
    const stmts = [];
    for (const row of have) {
      if (!want.has(row.player_id)) {
        stmts.push(env.DB.prepare("DELETE FROM proposal_votes WHERE proposal_id = ? AND player_id = ?").bind(poll.id, row.player_id));
      }
    }
    const haveVote = new Map(have.map(r => [r.player_id, r.vote]));
    for (const [playerId, vote] of want) {
      if (haveVote.get(playerId) === vote) continue;
      stmts.push(env.DB.prepare(`
        INSERT INTO proposal_votes (proposal_id, player_id, vote) VALUES (?, ?, ?)
        ON CONFLICT (proposal_id, player_id) DO UPDATE SET vote = excluded.vote, voted_at = datetime('now')
      `).bind(poll.id, playerId, vote));
    }
    stmts.push(env.DB.prepare("UPDATE proposals SET discord_synced_at = datetime('now') WHERE id = ?").bind(poll.id));
    await env.DB.batch(stmts);
    synced++;
  }
  return synced;
}

function formatProposalResult(p, yes, no, ruleName) {
  const count = `${yes} yes · ${no} no`;
  const reopen = "It's shelved, and can be reopened from the app.";
  const effect = {
    add: ` **${ruleName}** is added to #pod_rules.`,
    change: ` **${ruleName}** is updated in #pod_rules.`,
    remove: ` **${ruleName}** is removed from #pod_rules.`,
  }[p.kind === "rule" && p.rule_action] || "";
  let line;
  if (p.status === "open") {
    line = `🤝 **Tied** (${count}). It's settled by a team battle; the result will be posted here.`;
  } else if (p.status === "adopted" || p.status === "trial") {
    line = p.tie_winner === "yes" ? `⚔️ **Yes won the team battle**, so it passes.${effect}` : `✅ **Passed** (${count}).${effect}`;
  } else if (p.tie_winner === "no") {
    line = `⚔️ **No won the team battle**, so it doesn't pass. ${reopen}`;
  } else if (p.shelved_reason === "majority_no") {
    line = `❌ **Didn't pass** (${count}). ${reopen}`;
  } else {
    line = `⌛ **Nobody voted.** ${reopen}`;
  }
  return `**${p.title}**\n${line}`;
}

// Ends the poll of every proposal that's been decided since, and posts the
// result under it. A decision is only ever made by settleProposals, so run
// this after anything that settles (every proposals read and write, and the
// cron).
async function closeDecidedProposalPolls(env) {
  if (!env.POD_VOTE_KEY) return 0;
  // Decided ones, plus ones whose deadline passed while tied (settle has
  // already run, so an open one past its deadline is always a tie).
  const { results } = await env.DB.prepare(`
    SELECT p.*, r.name AS target_rule_name FROM proposals p
    LEFT JOIN house_rules r ON r.id = p.rule_target_id
    WHERE p.discord_message_id IS NOT NULL AND p.discord_closed_at IS NULL
      AND (p.status != 'open' OR p.voting_closes_at <= datetime('now'))
  `).all();
  let closed = 0;
  for (const p of results) {
    const tally = await env.DB.prepare(`
      SELECT SUM(vote = 'yes') AS yes, SUM(vote = 'no') AS no FROM proposal_votes WHERE proposal_id = ?
    `).bind(p.id).first();
    try {
      await podVoteCall(env, "close", {
        messageId: p.discord_message_id,
        resultText: formatProposalResult(p, tally.yes || 0, tally.no || 0, p.rule_action === "add" ? p.rule_name : p.target_rule_name),
      });
    } catch (err) {
      console.error(`proposal ${p.id}: closing the poll failed: ${err.message}`);
      if (!err.gone) continue;
    }
    await env.DB.prepare("UPDATE proposals SET discord_closed_at = datetime('now') WHERE id = ?").bind(p.id).run();
    closed++;
  }
  return closed;
}

// ---------- #pod_rules mirror ----------
// Keeps pod_rules_messages a copy of the Discord #pod_rules channel, read
// through archidekt-trading-app's /api/internal/pod-rules/list (same
// POD_VOTE_KEY). First step toward keeping that channel in step with the
// house rules proposals add, change or remove: this says what's there now
// and which message holds what. Re-read at most every
// POD_RULES_SYNC_MIN_AGE_MINUTES from the 5-minute cron, and only rows that
// changed are written.
const POD_RULES_SYNC_MIN_AGE_MINUTES = 30;

async function syncPodRulesChannel(env, { force = false } = {}) {
  if (!env.POD_VOTE_KEY) return false;
  if (!force) {
    const last = await env.DB.prepare(
      "SELECT 1 AS fresh FROM pod_rules_channel WHERE synced_at > datetime('now', ?)"
    ).bind(`-${POD_RULES_SYNC_MIN_AGE_MINUTES} minutes`).first();
    if (last) return false;
  }
  const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/pod-rules/list`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pod-Vote-Key": env.POD_VOTE_KEY },
    body: "{}",
    signal: AbortSignal.timeout(POD_VOTE_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`pod-rules/list failed: HTTP ${res.status} ${data.error || ""}`.trim());

  const rows = data.messages.map((m, position) => ({
    message_id: m.id,
    position,
    author_id: m.authorId,
    author_name: m.authorName,
    author_is_bot: m.authorIsBot ? 1 : 0,
    author_is_this_bot: m.authorIsThisBot ? 1 : 0,
    content: m.content || "",
    embeds_json: JSON.stringify(m.embeds || []),
    attachments: m.attachments || 0,
    pinned: m.pinned ? 1 : 0,
    created_at: m.createdAt || null,
    edited_at: m.editedAt || null,
  }));
  const cols = Object.keys(rows[0] || { message_id: 0 });
  const { results: have } = await env.DB.prepare("SELECT * FROM pod_rules_messages").all();
  const haveById = new Map(have.map(r => [r.message_id, r]));
  const wantIds = new Set(rows.map(r => r.message_id));

  const stmts = [];
  for (const r of have) {
    if (!wantIds.has(r.message_id)) stmts.push(env.DB.prepare("DELETE FROM pod_rules_messages WHERE message_id = ?").bind(r.message_id));
  }
  for (const r of rows) {
    const old = haveById.get(r.message_id);
    if (old && cols.every(c => old[c] === r[c])) continue;
    stmts.push(env.DB.prepare(
      `INSERT OR REPLACE INTO pod_rules_messages (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
    ).bind(...cols.map(c => r[c])));
  }
  stmts.push(env.DB.prepare(`
    INSERT INTO pod_rules_channel (id, channel_id, bot_user_id, synced_at) VALUES (1, ?, ?, datetime('now'))
    ON CONFLICT (id) DO UPDATE SET channel_id = excluded.channel_id, bot_user_id = excluded.bot_user_id, synced_at = excluded.synced_at
  `).bind(data.channelId, data.botUserId));
  await env.DB.batch(stmts);
  return true;
}

// ---------- #pod_rules: one bot message per house rule ----------
// house_rules is the source of truth; publishPodRules makes the channel
// match it -- posts a rule that has no message yet, edits one whose text
// no longer matches, deletes one that was removed -- through
// archidekt-trading-app's /api/internal/pod-rules/{post,edit,delete}.
// Rules show as bullets with a short bold name, never a number, so a
// removal never renumbers anything. Off until
// pod_rules_channel.publishing = 1 (set once the first post's text was
// approved); safe to run every cron tick, since with nothing to change it
// makes no Discord calls.
const POD_RULES_HEADER = "📜 **Pod Rules**\nKept up to date by the pod app: a rule is only added, changed or removed by a pod vote.";

function renderHouseRule(rule) {
  return `• **${rule.name}:** ${rule.text}`;
}

async function podRulesCall(env, route, body) {
  const res = await fetch(`${ARCHIDEKT_TRADING_APP_BASE_URL}/api/internal/pod-rules/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pod-Vote-Key": env.POD_VOTE_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(POD_VOTE_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`pod-rules/${route} failed: HTTP ${res.status} ${data.error || ""}`.trim());
    err.gone = !!data.gone;
    throw err;
  }
  return data;
}

// Returns what it did, for the log. Stops at the first failure so the
// channel never gets rules out of order; the next tick picks up from there.
async function publishPodRules(env) {
  if (!env.POD_VOTE_KEY) return null;
  const channel = await env.DB.prepare("SELECT publishing, header_message_id FROM pod_rules_channel WHERE id = 1").first();
  if (!channel || !channel.publishing) return null;
  const done = { posted: 0, edited: 0, deleted: 0 };

  if (!channel.header_message_id) {
    const posted = await podRulesCall(env, "post", { content: POD_RULES_HEADER });
    await env.DB.prepare("UPDATE pod_rules_channel SET header_message_id = ? WHERE id = 1").bind(posted.messageId).run();
    done.posted++;
  }

  const { results: rules } = await env.DB.prepare("SELECT * FROM house_rules ORDER BY position, id").all();
  for (const rule of rules) {
    if (rule.status === "removed") {
      if (!rule.discord_message_id) continue;
      await podRulesCall(env, "delete", { messageId: rule.discord_message_id });
      await env.DB.prepare("UPDATE house_rules SET discord_message_id = NULL, discord_content = NULL WHERE id = ?").bind(rule.id).run();
      done.deleted++;
      continue;
    }
    const content = renderHouseRule(rule);
    if (rule.discord_message_id && rule.discord_content === content) continue;
    if (rule.discord_message_id) {
      try {
        await podRulesCall(env, "edit", { messageId: rule.discord_message_id, content });
        await env.DB.prepare("UPDATE house_rules SET discord_content = ? WHERE id = ?").bind(content, rule.id).run();
        done.edited++;
        continue;
      } catch (err) {
        // Its message was deleted by hand: post it again below.
        if (!err.gone) throw err;
      }
    }
    const posted = await podRulesCall(env, "post", { content });
    await env.DB.prepare("UPDATE house_rules SET discord_message_id = ?, discord_content = ? WHERE id = ?")
      .bind(posted.messageId, content, rule.id).run();
    done.posted++;
  }
  return done;
}

// GET /debug/pod-rules -- every message publishPodRules would post, in
// order, and whether it's already in the channel. Posts nothing.
async function handleDebugPodRules(env) {
  const channel = await env.DB.prepare("SELECT publishing, header_message_id FROM pod_rules_channel WHERE id = 1").first();
  const { results: rules } = await env.DB.prepare("SELECT * FROM house_rules WHERE status = 'active' ORDER BY position, id").all();
  return jsonResponse({
    publishing: !!(channel && channel.publishing),
    messages: [
      { content: POD_RULES_HEADER, posted: !!(channel && channel.header_message_id) },
      ...rules.map(r => ({ rule: r.name, locked: !!r.locked, content: renderHouseRule(r), posted: !!r.discord_message_id && r.discord_content === renderHouseRule(r) })),
    ],
  }, 200, { "Cache-Control": "no-store" });
}

// ---------- Deadline reminders ----------
// Every minute: for each open vote that's close to its deadline, DM the
// active members who haven't voted yet -- 3 days, 1 day, 3 hours, 1 hour
// and 10 minutes before it closes, each once (proposal_reminders). Only the
// stage that's due now is sent: one the cron missed is skipped, never sent
// late on top of a newer one. A polled vote's voters are re-read from
// Discord first, so nobody who just voted there gets one. Through
// archidekt-trading-app's /api/internal/pod-vote/remind; a failed call
// isn't recorded, so it's retried the next minute.
const PROPOSAL_REMINDER_STAGES = [
  { stage: "10m", minutes: 10, left: "10 minutes" },
  { stage: "1h", minutes: 60, left: "1 hour" },
  { stage: "3h", minutes: 180, left: "3 hours" },
  { stage: "1d", minutes: 1440, left: "1 day" },
  { stage: "3d", minutes: 4320, left: "3 days" },
];

function dueReminderStage(minutesLeft) {
  if (minutesLeft <= 0) return null;
  return PROPOSAL_REMINDER_STAGES.find(s => minutesLeft <= s.minutes) || null;
}

async function runProposalReminders(env, now = Date.now()) {
  if (!env.POD_VOTE_KEY) return [];
  const { results: open } = await env.DB.prepare(`
    SELECT id, title, voting_closes_at, discord_url, discord_message_id FROM proposals
    WHERE status = 'open' AND voting_closes_at > datetime('now') AND voting_closes_at <= datetime('now', '+3 days', '+1 minute')
  `).all();
  const done = [];
  for (const p of open) {
    const closesMs = sqlTimeMs(p.voting_closes_at);
    const due = dueReminderStage((closesMs - now) / 60000);
    if (!due) continue;
    const already = await env.DB.prepare("SELECT 1 AS x FROM proposal_reminders WHERE proposal_id = ? AND stage = ?").bind(p.id, due.stage).first();
    if (already) continue;

    if (p.discord_message_id) {
      await syncProposalPolls(env, { onlyId: p.id }).catch(err => console.error(`proposal ${p.id}: pre-reminder sync failed: ${err.message}`));
    }
    const { results: waiting } = await env.DB.prepare(`
      SELECT pl.discord_user_id FROM players pl
      WHERE pl.active = 1 AND pl.playgroup_user_id IS NOT NULL AND pl.discord_user_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM proposal_votes v WHERE v.proposal_id = ? AND v.player_id = pl.id)
    `).bind(p.id).all();

    let sent = 0;
    let failed = 0;
    if (waiting.length) {
      try {
        const result = await podVoteCall(env, "remind", {
          discordIds: waiting.map(w => w.discord_user_id),
          title: p.title,
          voteUrl: p.discord_url || APP_URL,
          closesAtUnix: Math.floor(closesMs / 1000),
          inDiscord: !!p.discord_url,
          left: due.left,
        });
        sent = (result.sent || []).length;
        failed = (result.failed || []).length;
      } catch (err) {
        console.error(`proposal ${p.id}: ${due.stage} reminder failed, retrying next minute: ${err.message}`);
        continue;
      }
    }
    await env.DB.prepare("INSERT OR IGNORE INTO proposal_reminders (proposal_id, stage, sent, failed) VALUES (?, ?, ?, ?)")
      .bind(p.id, due.stage, sent, failed).run();
    done.push({ proposalId: p.id, stage: due.stage, sent, failed });
  }
  return done;
}

// The 5-minute cron: catch up every poll's votes, settle, close what's
// decided -- so a poll ends on time even if nobody opens the app.
async function runProposalPollSync(env) {
  if (!env.POD_VOTE_KEY) return;
  await syncProposalPolls(env);
  await computeProposalsData(env, null);
  await closeDecidedProposalPolls(env);
  // Its own failure (say, the rules channel unreadable) never holds up
  // the vote sync above.
  await syncPodRulesChannel(env).catch(err => console.error(`#pod_rules sync failed: ${err.message}`));
  await publishPodRules(env).catch(err => console.error(`#pod_rules publish failed: ${err.message}`));
}

// GET /debug/proposal-discord?id=N -- what postProposalToDiscord would post
// for proposal N (the poll, and who'd be DMed), without posting anything.
async function handleDebugProposalDiscord(request, env) {
  const id = Number(new URL(request.url).searchParams.get("id"));
  if (!Number.isInteger(id)) return jsonResponse({ error: "?id=<proposal id> is required" }, 400);
  const post = await buildProposalDiscordPost(env, id);
  if (!post) return jsonResponse({ error: "That proposal doesn't exist." }, 404);
  return jsonResponse({
    enabled: !!env.POD_VOTE_KEY,
    proposalId: id,
    poll: post.poll,
    votesIn: post.poll ? "discord" : "app",
    dm: post.members.map(m => ({ name: m.name, reachable: !!m.discord_user_id })),
  }, 200, { "Cache-Control": "no-store" });
}

// ---------- router ----------

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    const url = new URL(request.url);

    // The live table is polled every few seconds by every phone at the
    // table -- all behind the venue's one Wi-Fi IP -- so it's counted per
    // signed-in person with a higher ceiling, not against the shared IP.
    const isTableRoute = url.pathname === "/table";
    const rateLimitOpts = isTableRoute
      ? { key: await tableRateLimitKey(request), max: TABLE_RATE_LIMIT_MAX_REQUESTS }
      : {};
    if (await isRateLimited(request, ctx, rateLimitOpts)) {
      return jsonResponse(
        { error: "Too many requests, slow down." },
        429,
        { "Retry-After": String(RATE_LIMIT_WINDOW_SECONDS) }
      );
    }

    if (request.method === "GET" && url.pathname === "/auth/discord/callback") {
      return handleDiscordCallback(request, env);
    }

    if (request.method === "POST" && url.pathname === "/auth/logout") {
      return handleAuthLogout(request, env);
    }

    if (request.method === "GET" && url.pathname === "/auth/me") {
      return handleAuthMe(request, env);
    }

    // Amass pod bridge: its own shared key, checked inside the handler.
    if (request.method === "GET" && url.pathname === "/internal/player-decks") {
      return handleInternalPlayerDecks(request, env, url);
    }

    // Everything below requires a valid Discord session -- the whole app,
    // reads included, not just writes. Checked once here rather than
    // per-handler: a route added later can't accidentally ship
    // unauthenticated by someone forgetting its own guard, and it means
    // the three /auth/* routes above are the only ones ever reachable
    // signed out (there'd be no way to sign in otherwise) -- with one
    // narrow exception right below for scripts/discord_report.py, which
    // has no Discord account of its own to sign in with.
    //
    // INTERNAL_KEY_PATHS is that exception: GET /players, /games, and
    // /deck-win-rates are the exact three endpoints post-discord-live.yml
    // (GitHub Actions) calls directly to build the Discord report -- a
    // matching X-Internal-Key header unlocks only those, nothing else
    // (never a write, never /roster-diff or /playgroup-games either).
    // INTERNAL_API_KEY is a separate secret from DISCORD_CLIENT_SECRET,
    // not tied to any player, so it can't be revoked by unlinking
    // someone's Discord and doesn't expire like a session does.
    const internalKey = request.headers.get("X-Internal-Key");
    const isValidInternalKey = !!internalKey && !!env.INTERNAL_API_KEY && internalKey === env.INTERNAL_API_KEY;
    const INTERNAL_KEY_PATHS = new Set(["/players", "/games", "/deck-win-rates"]);
    const usingInternalKey = isValidInternalKey && request.method === "GET" && INTERNAL_KEY_PATHS.has(url.pathname);

    // Internal key only: no signed-in player needs the video's raw data.
    if (request.method === "GET" && url.pathname === "/season-video-data") {
      return isValidInternalKey ? handleSeasonVideoData(env, url) : jsonResponse({ error: "Forbidden" }, 403);
    }

    if (request.method === "POST" && url.pathname === "/season-announce") {
      return isValidInternalKey ? handleSeasonAnnounce(env, url) : jsonResponse({ error: "Forbidden" }, 403);
    }

    let session = null;
    if (!usingInternalKey) {
      session = await requireSession(request, env);
      if (!session) {
        return jsonResponse({ error: "Sign in required" }, 401);
      }
    }

    if (isTableRoute && request.method === "GET") {
      return handleTableRead(request, env, session);
    }

    if (isTableRoute && request.method === "POST") {
      return handleTableWrite(request, env, ctx, session);
    }

    if (request.method === "GET" && url.pathname === "/deck-builder/candidates") {
      return handleDeckBuilderCandidates(env, ctx, session, url);
    }

    if (request.method === "POST" && url.pathname === "/deck-builder/combos") {
      return handleDeckBuilderCombos(request);
    }

    if (request.method === "POST" && url.pathname === "/deck-builder/read-request") {
      return handleDeckBuilderReadRequest(request, env, ctx);
    }

    if (request.method === "POST" && url.pathname === "/deck-builder/build-hints") {
      return handleDeckBuilderBuildHints(request, env, session);
    }

    if (request.method === "GET" && url.pathname === "/my-decks") {
      return handleMyDecks(env, session);
    }

    if (request.method === "POST" && url.pathname === "/my-decks/link") {
      return handleMyDeckLink(request, env, session);
    }

    if (request.method === "GET" && url.pathname === "/my-decks/cards") {
      return handleMyDeckCards(env, ctx, session, url);
    }

    if (request.method === "POST" && url.pathname === "/archidekt/card-ids") {
      return handleArchidektCardIds(request, env, session);
    }

    if (request.method === "POST" && url.pathname === "/archidekt/decks") {
      return handleArchidektDeckCreate(request, env, session);
    }

    if (url.pathname === "/deck-builder/builds" && ["GET", "POST", "DELETE"].includes(request.method)) {
      return handleDeckBuilderBuilds(request, env, session, url);
    }

    if (request.method === "POST" && url.pathname === "/deck-builder/gems") {
      return handleDeckBuilderGems(request, env, ctx, session);
    }

    if (request.method === "POST" && url.pathname === "/deck-builder/owners") {
      return handleDeckBuilderOwners(request, env, session);
    }

    if (request.method === "POST" && url.pathname === "/deck-builder/collection-picks") {
      return handleDeckBuilderCollectionPicks(request, env, ctx, session);
    }

    if (request.method === "GET" && url.pathname === "/playgroup-games") {
      return handlePlaygroupGames(env, ctx, request);
    }

    if (request.method === "GET" && url.pathname === "/roster-diff") {
      return handleRosterDiff(env, ctx);
    }

    if (request.method === "GET" && url.pathname === "/players") {
      return handlePlayers(env, session);
    }

    if (request.method === "POST" && url.pathname === "/players/active") {
      return handlePlayerActiveWrite(request, env, session);
    }

    if (request.method === "GET" && url.pathname === "/proposals") {
      return handleProposalsRead(env, ctx, session);
    }

    if (request.method === "POST" && url.pathname.startsWith("/proposals")) {
      return handleProposalsWrite(request, env, ctx, session, url.pathname);
    }

    if (request.method === "GET" && url.pathname === "/games") {
      return handleGames(env);
    }

    if (request.method === "GET" && url.pathname === "/rankings") {
      return handleRankings(env);
    }

    if (request.method === "GET" && url.pathname === "/deck-win-rates") {
      return handleDeckWinRates(env);
    }

    if (request.method === "GET" && url.pathname === "/achievements") {
      return handleAchievements(request, env, session, ctx);
    }

    if (request.method === "POST" && url.pathname === "/achievements/backfill") {
      return handleAchievementsBackfill(
        env, url.searchParams.get("force") === "true", url.searchParams.get("season"), url.searchParams.get("after")
      );
    }

    if (request.method === "POST" && url.pathname === "/achievements/backfill-runner-ups") {
      return handleRunnerUpBackfill(env, url.searchParams.get("dryRun") === "true");
    }

    if (request.method === "GET" && url.pathname === "/trophy-case") {
      return handleTrophyCase(request, env, session);
    }

    if (request.method === "GET" && url.pathname === "/trophy-leaderboard") {
      return handleTrophyLeaderboard(env);
    }

    if (request.method === "POST" && url.pathname === "/trophy-case/pins") {
      return handleTrophyPinsWrite(request, env, session);
    }

    if (request.method === "POST" && url.pathname === "/seasons/close") {
      return handleSeasonClose(request, env, ctx, session);
    }

    if (request.method === "GET" && url.pathname === "/debug/pod-rules") {
      return handleDebugPodRules(env);
    }

    if (request.method === "GET" && url.pathname === "/debug/proposal-discord") {
      return handleDebugProposalDiscord(request, env);
    }

    if (request.method === "GET" && url.pathname === "/debug/season-winners") {
      return handleDebugSeasonWinners(request, env);
    }

    if (request.method === "GET" && url.pathname === "/debug/game") {
      return handleDebugGame(request, env);
    }

    if (request.method === "GET" && url.pathname === "/debug/decks") {
      return handleDebugDecks(request, env);
    }

    if (request.method === "GET" && url.pathname === "/debug/games-list") {
      return handleDebugGamesList(request, env);
    }

    if (request.method === "GET" && url.pathname === "/debug/leagues") {
      return handleDebugLeagues(env);
    }

    if (request.method === "GET" && url.pathname === "/debug/league-game-ids") {
      return handleDebugLeagueGameIds(request, env);
    }

    if (request.method === "POST" && url.pathname === "/games") {
      return handleGamesWrite(request, env, ctx, session);
    }

    if (request.method === "POST" && url.pathname === "/roster") {
      return handleRosterWrite(request, env);
    }

    if (request.method === "POST" && url.pathname === "/decks/bracket") {
      return handleDeckBracketWrite(request, env);
    }

    if (request.method === "POST" && url.pathname === "/decks/bracket-check") {
      return handleBracketCheck(request, env);
    }

    if (request.method === "POST" && url.pathname === "/decks/potential-bracket-4") {
      return handleDeckPotentialBracket4Write(request, env);
    }

    return new Response("Not found", { status: 404, headers: corsHeaders() });
  },

  // wrangler.toml [triggers]: hourly, keep the Decks tab's stored deck
  // copies fresh (refreshDeckSnapshots); every 5 minutes, sync the Discord
  // proposal polls (runProposalPollSync).
  async scheduled(event, env, ctx) {
    if (event.cron === "* * * * *") {
      ctx.waitUntil(runProposalReminders(env).catch(err => console.error(`proposal reminders failed: ${err.message}`)));
      return;
    }
    if (event.cron === "*/5 * * * *") {
      ctx.waitUntil(runProposalPollSync(env).catch(err => console.error(`proposal poll sync failed: ${err.message}`)));
      return;
    }
    ctx.waitUntil(lockInEndedSeasons(env, ctx).catch(err => console.error(`season lock-in job failed: ${err.message}`)));
    ctx.waitUntil(
      refreshDeckSnapshots(env, ctx).catch(err => console.error(`deck snapshot job failed: ${err.message}`))
    );
    ctx.waitUntil(
      refreshBracketChecks(env, null, BRACKET_CHECK_JOB_MAX_AGE_HOURS, BRACKET_CHECK_JOB_PER_RUN)
        .catch(err => console.error(`bracket check job failed: ${err.message}`))
    );
  },
};
