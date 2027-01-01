// Tied trophies are shared (cloudflare-worker/relay.js): computing co-winners,
// minting a row for each, and what GET /achievements, the Trophy Case and the
// season-close announcement show. Real schema.sql in memory; all of relay.js
// is loaded, since these paths touch most of the trophy code.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

const DIR = path.join(__dirname, "..", "cloudflare-worker");
const read = f => fs.readFileSync(path.join(DIR, f), "utf8");
const relay = vm.createContext({ console, URL, Response, Request, Headers, TextEncoder, TextDecoder, crypto, fetch: () => { throw new Error("no network"); }, setTimeout });
vm.runInContext(read("relay.js").replace(/^export default /m, "var worker = ") + "\nvar TROPHIES = ACHIEVEMENTS;", relay);
const plain = x => JSON.parse(JSON.stringify(x));

function d1(db) {
  const stmt = (sql, params = []) => ({
    sql, params,
    bind: (...p) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => db.prepare(sql).run(...params),
  });
  return { prepare: sql => stmt(sql), batch: async list => list.map(s => ({ meta: { changes: Number(db.prepare(s.sql).run(...s.params).changes) } })) };
}

// Ann, Bea and Cat with only trophy-relevant rows; ctx is what
// gatherAchievementContext would return.
const NAMES = { 1: "Cat", 2: "Ann", 3: "Bea", 4: "Dee" };
function ctxOf({ rates = {}, event = [], results = [] }) {
  const eventStats = event.map(([player_id, row], i) => ({ game_id: i + 1, player_id, name: NAMES[player_id], ...row }));
  return {
    eventStats,
    eventStatsByPlayer: relay.groupByPlayer(eventStats),
    gameResults: results.map(([player_id, row], i) => ({ game_id: i + 1, player_id, name: NAMES[player_id], ...row })),
    rankings: Object.entries(rates).map(([id, rate]) => ({ playerId: Number(id), player: NAMES[id], rate, wins: 1, losses: 1 })).sort((a, b) => b.rate - a.rate),
  };
}
const pick = (ctx, id) => {
  const c = relay.computeSeasonAchievements(ctx).find(x => x.id === id);
  return { winners: plain(c.winners.map(w => w.name)), runnerUp: c.runnerUp ? c.runnerUp.name : null };
};

test("a clear winner stays the only one", () => {
  const ctx = ctxOf({ event: [[1, { knockouts: 3 }], [2, { knockouts: 2 }]] });
  assert.deepEqual(pick(ctx, "most-knockouts-game"), { winners: ["Cat"], runnerUp: "Ann" });
});

test("everyone tied at the top wins, and the runner-up is the next one down", () => {
  const ctx = ctxOf({ event: [[1, { knockouts: 3 }], [2, { knockouts: 3 }], [3, { knockouts: 3 }], [4, { knockouts: 1 }]] });
  assert.deepEqual(pick(ctx, "most-knockouts-game"), { winners: ["Ann", "Bea", "Cat"], runnerUp: "Dee" });
});

test("the same player matching their own best twice isn't a tie", () => {
  const ctx = ctxOf({ event: [[1, { knockouts: 3 }], [1, { knockouts: 3 }], [2, { knockouts: 1 }]] });
  assert.deepEqual(pick(ctx, "most-knockouts-game"), { winners: ["Cat"], runnerUp: "Ann" });
});

test("nobody left means no runner-up", () => {
  const ctx = ctxOf({ event: [[1, { knockouts: 2 }], [2, { knockouts: 2 }]] });
  assert.deepEqual(pick(ctx, "most-knockouts-game"), { winners: ["Ann", "Cat"], runnerUp: null });
});

test("averages that only round the same are not shared", () => {
  const fun = (id, ...ratings) => ratings.map(fun_rating => [id, { fun_rating }]);
  const ctx = ctxOf({ event: [...fun(1, 4, 4, 4, 4, 5, 4, 4), ...fun(2, 4, 4, 4, 4, 4, 5, 4, 4)] });
  assert.deepEqual(pick(ctx, "most-fun"), { winners: ["Cat"], runnerUp: "Ann" });
});

test("podium ties share the place and use up the next one", () => {
  const podium = rates => ["season-champion", "second-place", "third-place"].map(id => pick(ctxOf({ rates }), id).winners);
  assert.deepEqual(podium({ 1: 0.4, 2: 0.3, 3: 0.2, 4: 0.1 }), [["Cat"], ["Ann"], ["Bea"]]);
  assert.deepEqual(podium({ 1: 0.4, 2: 0.4, 3: 0.2, 4: 0.1 }), [["Ann", "Cat"], [], ["Bea"]]);
  assert.deepEqual(podium({ 1: 0.4, 2: 0.3, 3: 0.3, 4: 0.1 }), [["Cat"], ["Ann", "Bea"], []]);
  assert.deepEqual(podium({ 1: 0.4, 2: 0.3, 3: 0.2, 4: 0.2 }), [["Cat"], ["Ann"], ["Bea", "Dee"]]);
});

test("a shared trophy counts for each winner in the biggest haul", () => {
  const w = id => ({ playerId: id, name: NAMES[id] });
  const haul = relay.computeTrophyHaul([{ winners: [w(1), w(2)] }, { winners: [w(1)] }, { winners: [w(2)] }, { winners: [] }]);
  assert.equal(haul.count, 2);
  assert.deepEqual(plain(haul.players.map(p => p.playerName)), ["Ann", "Cat"]);
});

function seededDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(read("schema.sql"));
  db.exec("PRAGMA foreign_keys = OFF");
  for (const [id, name] of Object.entries(NAMES)) db.prepare("INSERT INTO players (id, name, playgroup_user_id, active) VALUES (?, ?, ?, 1)").run(Number(id), name, `u${id}`);
  db.exec("INSERT INTO seasons (id, label, closed_at) VALUES (3, 'Season 3', '2026-09-26'), (4, 'Season 4', '2026-12-31')");
  return db;
}

test("minting writes every co-winner; achievements and the Trophy Case show them", async () => {
  const db = seededDb();
  const env = { DB: d1(db) };
  const computed = relay.computeSeasonAchievements(ctxOf({ event: [[1, { knockouts: 3 }], [2, { knockouts: 3 }], [3, { knockouts: 2 }]] }));
  await relay.mintSeasonAwardsIfNeeded(env, 4, computed);
  await relay.mintSeasonAwardsIfNeeded(env, 4, computed); // already minted: no-op
  const rows = db.prepare("SELECT player_id, runner_up_player_id FROM season_awards WHERE achievement_id = 'most-knockouts-game' ORDER BY player_id").all();
  assert.deepEqual(plain(rows), [{ player_id: 1, runner_up_player_id: 3 }, { player_id: 2, runner_up_player_id: 3 }]);

  const slotFor = async id => {
    const res = await relay.handleTrophyCase(new Request(`https://x/trophy-case?player=${id}`), env, { playerId: id });
    return (await res.json()).slots.find(s => s.id === "most-knockouts-game");
  };
  const ann = await slotFor(2);
  assert.equal(ann.count, 1);
  assert.equal(ann.holders, 2);
  assert.deepEqual(ann.history[0].sharedWith, ["Cat"]);
  assert.equal((await slotFor(3)).runnerUp.winnerName, "Ann and Cat");

  const res = await relay.handleAchievements(new Request("https://x/achievements?season=4"), env, {}, { waitUntil() {} });
  const a = (await res.json()).achievements.find(x => x.id === "most-knockouts-game");
  assert.deepEqual(a.winners.map(w => w.name), ["Ann", "Cat"]);
  assert.equal(a.winner.name, "Ann");
});

test("a season minted with one winner per tie keeps showing just that one", async () => {
  const db = seededDb();
  const stats = db.prepare("INSERT INTO season_awards (season_id, achievement_id, player_id, value, display, runner_up_player_id, runner_up_value, runner_up_display) VALUES (3, 'most-decks', 1, 13, '13 different decks', 2, 13, '13 different decks')");
  stats.run();
  const res = await relay.handleAchievements(new Request("https://x/achievements?season=3"), { DB: d1(db) }, {}, { waitUntil() {} });
  const a = (await res.json()).achievements.find(x => x.id === "most-decks");
  assert.deepEqual(a.winners.map(w => w.name), ["Cat"]);
});

test("the migration keeps every row and matches schema.sql", () => {
  const db = seededDb();
  const shape = () => plain(db.prepare("PRAGMA table_info(season_awards)").all());
  const wanted = shape();
  db.exec("DROP TABLE season_awards");
  db.exec(`CREATE TABLE season_awards (season_id INTEGER NOT NULL REFERENCES seasons(id), achievement_id TEXT NOT NULL, player_id INTEGER NOT NULL REFERENCES players(id), value REAL, display TEXT NOT NULL, minted_at TEXT NOT NULL DEFAULT (datetime('now')), runner_up_player_id INTEGER REFERENCES players(id), runner_up_value REAL, runner_up_display TEXT, PRIMARY KEY (season_id, achievement_id));
    CREATE INDEX idx_season_awards_player ON season_awards(player_id);
    CREATE INDEX idx_season_awards_runner_up ON season_awards(runner_up_player_id);
    INSERT INTO season_awards VALUES (3, 'most-decks', 1, 13, '13 different decks', '2026-09-26', 2, 13, '13 different decks'), (3, 'wooden-spoon', 2, 4, '4 last-place finishes', '2026-09-26', NULL, NULL, NULL);`);
  const all = () => plain(db.prepare("SELECT * FROM season_awards ORDER BY achievement_id").all());
  const before = all();
  db.exec(read("migration_2026_12_shared_trophies.sql"));
  assert.deepEqual(all(), before);
  assert.deepEqual(shape(), wanted);
  db.exec("INSERT INTO season_awards (season_id, achievement_id, player_id, display) VALUES (3, 'most-decks', 2, 'x')");
});

// Season 4 has one game and its league has ended; Season 5's is the active one.
function endedSeason() {
  const db = seededDb();
  db.exec("UPDATE seasons SET closed_at = NULL, playgroup_league_id = '40' WHERE id = 4");
  db.exec("INSERT INTO seasons (id, label, playgroup_league_id) VALUES (5, 'Season 5', '50')");
  db.exec("INSERT INTO games (id, season_id, game_num, played_at, pod_size) VALUES (1, 4, 1, '2026-12-01', 2)");
  db.exec("INSERT INTO game_event_stats (game_id, player_id, knockouts) VALUES (1, 1, 2)");
  const calls = [], waits = [];
  relay.fetch = async (url, init) => { calls.push([String(url), JSON.parse(init.body)]); return new Response("nope", { status: 500 }); };
  relay.console = { ...console, error() {} };
  relay.getActiveLeagueId = async () => ({ id: 50, name: "Season 5" });
  relay.gatherSeasonWinnersData = async () => ({ seasonLabel: "Season 4", placements: [{ place: 1, playerName: "Cat", winRate: 0.5, wins: 1, losses: 1 }], haul: null });
  const env = { DB: d1(db), GITHUB_TOKEN: "t", INTERNAL_API_KEY: "k" };
  return { db, env, calls, waits, execCtx: { waitUntil: p => waits.push(p) } };
}
const sent = calls => ({ video: calls.filter(c => c[1].event_type === "season-video").length, post: calls.filter(c => c[0].endsWith("/season-winners-announce")).length });

test("a season ended by the next league starting is announced and filmed once, on first read", async () => {
  const { db, env, calls, waits, execCtx } = endedSeason();
  const read = () => relay.handleAchievements(new Request("https://x/achievements?season=4"), env, {}, execCtx);
  await Promise.all([read(), read()]); // two people open it at once
  await read();
  await Promise.all(waits);
  assert.deepEqual(sent(calls), { video: 1, post: 1 });
  assert.deepEqual(calls.find(c => c[1].event_type)[1], { event_type: "season-video", client_payload: { season: 4 } });
  assert.ok(db.prepare("SELECT closed_at FROM seasons WHERE id = 4").get().closed_at);
});

test("the hourly job locks in an ended season nobody opened, and leaves the live one alone", async () => {
  const { db, env, calls, waits, execCtx } = endedSeason();
  db.exec("INSERT INTO games (id, season_id, game_num, played_at, pod_size) VALUES (2, 5, 1, '2027-01-02', 2)");
  db.exec("INSERT INTO game_event_stats (game_id, player_id, knockouts) VALUES (2, 1, 2)");
  await relay.lockInEndedSeasons(env, execCtx);
  await relay.lockInEndedSeasons(env, execCtx);
  await Promise.all(waits);
  assert.deepEqual(sent(calls), { video: 1, post: 1 });
  assert.equal(db.prepare("SELECT closed_at FROM seasons WHERE id = 5").get().closed_at, null);
});

test("the close button announces and films once, and refuses a season with no games", async () => {
  const { db, env, calls, waits, execCtx } = endedSeason();
  const close = () => relay.handleSeasonClose(new Request("https://x/seasons/close", { method: "POST" }), env, execCtx, { playerId: 1 });
  assert.equal((await close()).status, 409); // Season 5 is live and empty
  assert.equal(db.prepare("SELECT closed_at FROM seasons WHERE id = 5").get().closed_at, null);
  relay.getActiveLeagueId = async () => ({ id: 40, name: "Season 4" });
  assert.equal((await close()).status, 200);
  assert.equal((await (await close()).json()).alreadyClosed, true);
  await Promise.all(waits);
  assert.deepEqual(sent(calls), { video: 1, post: 1 });
});

test("resending the post needs the internal key and a locked-in season", async () => {
  const { db, env, calls } = endedSeason();
  relay.isRateLimited = async () => false;
  const post = (q, key) => relay.worker.fetch(new Request(`https://x/season-announce?season=${q}`, { method: "POST", headers: key ? { "X-Internal-Key": key } : {} }), env, { waitUntil() {} });
  assert.equal((await post(4)).status, 403);
  assert.equal((await post(4, "k")).status, 409);
  assert.equal(calls.length, 0);
  db.exec("INSERT INTO season_awards (season_id, achievement_id, player_id, display) VALUES (4, 'most-decks', 1, 'x')");
  assert.equal((await post(4, "k")).status, 502); // the fake trading app refuses it
  assert.deepEqual(sent(calls), { video: 0, post: 1 });
});

test("a league name becomes a plain season label", () => {
  for (const name of ["Amass a Gathering Season 5", "A mass a gathering season 5", "Season 5"]) assert.equal(relay.seasonLabelForLeague(name), "Season 5");
  assert.equal(relay.seasonLabelForLeague("Winter League"), "Winter League");
});

test("video data needs the internal key and refuses a season that isn't locked in", async () => {
  const db = seededDb();
  relay.isRateLimited = async () => false;
  const env = { DB: d1(db), INTERNAL_API_KEY: "k" };
  const get = (q, key) => relay.worker.fetch(new Request(`https://x/season-video-data?season=${q}`, { headers: key ? { "X-Internal-Key": key } : {} }), env, { waitUntil() {} });
  assert.equal((await get(4)).status, 403);
  assert.equal((await get(4, "wrong")).status, 403);
  assert.equal((await get("x", "k")).status, 400);
  assert.equal((await get(9, "k")).status, 404);
  assert.equal((await get(4, "k")).status, 409);
  db.exec("INSERT INTO season_awards (season_id, achievement_id, player_id, display) VALUES (4, 'most-decks', 1, 'x'), (4, 'most-decks', 2, 'x')");
  const res = await get(4, "k");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.season.label, "Season 4");
  assert.deepEqual(data.awards.map(a => a.winner), ["Cat", "Ann"]);
  assert.deepEqual([data.decks, data.games, data.players], [[], [], []]);
});
