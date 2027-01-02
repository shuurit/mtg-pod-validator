// Run with: node --test tests/*.test.js
// playgroup.gg's bracket as the deck's own (applyPlaygroupBracket in
// relay.js), and the flag on one its list rules out. The whole Worker file,
// against schema.sql in memory; the checks are stored ones, nothing fetched.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

const root = path.join(__dirname, "..");
const read = f => fs.readFileSync(path.join(root, f), "utf8");
const plain = v => JSON.parse(JSON.stringify(v));
const COMBO = { gameChangers: [], fastMana: [], combos: [{ cards: ["A", "B"], produces: ["Infinite mana"], url: "" }], review: [] };

// One deck: app = decks.bracket, pg = decks.playgroup_bracket, logged = the
// bracket and strength of its last game, floor = its stored bracket check.
function setup({ app = null, pg = null, baseline = 3, logged = null, floor = null }) {
  const sql = new DatabaseSync(":memory:");
  sql.exec(read("cloudflare-worker/schema.sql"));
  sql.exec("PRAGMA foreign_keys = OFF; INSERT INTO players (id, name, playgroup_user_id, active) VALUES (1, 'Ann', 11, 1);");
  sql.prepare("INSERT INTO decks (id, player_id, name, baseline_power, bracket, playgroup_bracket, decklist_url) VALUES (1, 1, 'Deck', ?, ?, ?, 'https://archidekt.com/decks/101')").run(baseline, app, pg);
  if (floor) sql.prepare("INSERT INTO deck_bracket_checks (deck_id, decklist_url, floor, facts_json, checked_at, attempted_at) VALUES (1, 'https://archidekt.com/decks/101', ?, ?, datetime('now'), datetime('now'))").run(floor, JSON.stringify(COMBO));
  const stmt = q => {
    // Only the last-game lookups are faked, so a game needs no full row.
    const fake = rows => rows.map(r => (logged && r && "last_logged_bracket" in r ? { ...r, last_logged_bracket: logged[0], computed_power: logged[1] } : r));
    let args = [];
    const api = {
      bind: (...a) => { args = a; return api; },
      all: async () => ({ results: fake(sql.prepare(q).all(...args)) }),
      first: async () => sql.prepare(q).get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...args).changes) } }),
    };
    return api;
  };
  const ctx = vm.createContext({
    fetch: async url => { throw new Error(`unexpected fetch ${url}`); }, console: { error() {}, log() {} }, URL, URLSearchParams, Response, Request, Headers,
    AbortSignal, crypto: globalThis.crypto, TextEncoder, TextDecoder, setTimeout, clearTimeout, structuredClone, btoa, atob,
  });
  vm.runInContext(read("cloudflare-worker/relay.js").replace("export default {", "const __worker = {") +
    "\ngetCurrentSeasonId = async () => 1;\nObject.assign(globalThis, { computePlayersData, fetchTableDecks, playerDeckRecords });", ctx);
  const env = { DB: { prepare: stmt, batch: async l => Promise.all(l.map(s => s.run())) } };
  return { ctx, env, sql, deck: async () => plain((await ctx.computePlayersData(env)).players[0].decks[0]) };
}
async function read1(opts) {
  const s = setup(opts);
  const d = await s.deck();
  const [t] = await s.ctx.fetchTableDecks(s.env, "d.id = ?", [1]);
  assert.equal(t.power, Number(d.power.toFixed(1)), "the table judges the same power the app shows");
  return [d.bracket, d.bracketSource, d.bracketPending, d.power, d.bracketCheck.listedTooLow];
}

test("playgroup.gg's bracket is used when the app has none of its own", async () => {
  assert.deepEqual(await read1({ pg: 4, logged: [3, 3.6] }), [4, "playgroup", true, 4, null]);
  assert.deepEqual(await read1({ pg: 3, logged: [3, 3.6] }), [3, "playgroup", false, 3.6, null], "same bracket: its earned strength stays");
  assert.deepEqual(await read1({ logged: [3, 3.6] }), [null, null, false, 3.6, null], "nothing on playgroup.gg: as before");
});

test("the app's own declaration wins over playgroup.gg's", async () => {
  assert.deepEqual(await read1({ app: 2, pg: 3, logged: [3, 3.9] }), [2, "app", true, 2, null]);
});

test("a deck with no games keeps its baseline unless playgroup.gg's bracket is a different one", async () => {
  assert.deepEqual(await read1({ pg: 3, baseline: 3.7 }), [3, "playgroup", false, 3.7, null]);
  assert.deepEqual(await read1({ pg: 4, baseline: 3.7 }), [4, "playgroup", true, 4, null]);
});

test("a listed bracket the list rules out is flagged, and the deck counts at its floor", async () => {
  assert.deepEqual(await read1({ pg: 2, logged: [2, 2.6], floor: 4 }), [4, "playgroup", true, 4, { bracket: 2, source: "playgroup" }]);
  assert.deepEqual(await read1({ pg: 3, logged: [4, 4.4], floor: 4 }), [4, "playgroup", false, 4.4, { bracket: 3, source: "playgroup" }], "raised to where it already plays");
  assert.deepEqual(await read1({ app: 3, pg: 4, logged: [3, 3.6], floor: 4 }), [4, "app", true, 4, { bracket: 3, source: "app" }]);
  assert.deepEqual(await read1({ app: 4, pg: 2, logged: [4, 4.4], floor: 4 }), [4, "app", false, 4.4, { bracket: 2, source: "playgroup" }], "right here, still wrong on playgroup.gg");
});

test("no flag when the listed bracket fits, or nobody listed one", async () => {
  assert.equal((await read1({ pg: 4, logged: [3, 3.6], floor: 4 }))[4], null);
  assert.equal((await read1({ logged: [3, 3.6], floor: 4 }))[4], null);
  assert.equal((await read1({ pg: 2 }))[4], null, "not checked yet");
});

test("My Decks gets playgroup.gg's bracket too", async () => {
  const s = setup({ pg: 4 });
  assert.equal((await s.ctx.playerDeckRecords(s.env, 1))[0].bracket, 4);
});

test("only a bracket picked over playgroup.gg's is kept as the app's own", () => {
  const app = read("app.js");
  const at = app.indexOf("function pickedOverPlaygroup(");
  const ctx = vm.createContext({});
  vm.runInContext(app.slice(at, app.indexOf("\n}\n", at) + 2), ctx);
  assert.equal(ctx.pickedOverPlaygroup(3, 3, 1), null);
  assert.equal(ctx.pickedOverPlaygroup(4, 2, 4), null, "raised by the check, not picked");
  assert.equal(ctx.pickedOverPlaygroup(4, 3, 1), 4);
  assert.equal(ctx.pickedOverPlaygroup(5, 2, 4), 5);
  assert.equal(ctx.pickedOverPlaygroup(3, null, null), null, "nothing listed to differ from");
});

test("a deck added at a bracket picked over playgroup.gg's stores it", async () => {
  const src = read("cloudflare-worker/relay.js");
  const name = /async function (\w+)\([^)]*\) \{(?:(?!\n\}\n)[\s\S])*?isValidRosterUpdatePayload\(payload\)/.exec(src)[1];
  const s = setup({});
  vm.runInContext(`globalThis.__add = ${name}`, s.ctx);
  const add = d => s.ctx.__add({ json: async () => ({ newPlayers: [], newDecksForExisting: [{ player: "Ann", power: 4, ...d }] }) }, s.env, { waitUntil() {} });
  assert.equal((await add({ name: "Picked", declaredBracket: 4 })).status, 201);
  assert.equal((await add({ name: "Listed", declaredBracket: null })).status, 201);
  assert.equal((await add({ name: "Bad", declaredBracket: 9 })).status, 400);
  assert.deepEqual(s.sql.prepare("SELECT name, bracket FROM decks WHERE id > 1 ORDER BY id").all().map(plain), [{ name: "Picked", bracket: 4 }, { name: "Listed", bracket: null }]);
});
