// Run with: node --test tests/*.test.js
// The bracket check in cloudflare-worker/relay.js: the whole Worker file,
// run against schema.sql in an in-memory SQLite database, with Archidekt and
// Commander Spellbook faked in the shapes they really answer in (Jan 2027).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

const root = path.join(__dirname, "..");
const read = f => fs.readFileSync(path.join(root, f), "utf8");
const plain = v => JSON.parse(JSON.stringify(v));
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });

const row = (name, categories = ["Creature"], flags = {}) => ({
  quantity: 1, categories, deletedAt: null, card: { oracleCard: { name, gameChanger: false, extraTurns: false, massLandDenial: false, ...flags } },
});
const GC = { gameChanger: true };
const archidekt = cards => ({
  categories: [
    { name: "Commander", isPremier: true, includedInDeck: true }, { name: "Creature", isPremier: false, includedInDeck: true },
    { name: "Maybeboard", isPremier: false, includedInDeck: false }, { name: "Cut list", isPremier: false, includedInDeck: false },
  ],
  cards: [row("The Commander", ["Commander"]), ...cards],
});
const variant = (names, produces, bracket, requires = []) => ({
  id: names.join("-"), uses: names.map(name => ({ card: { name }, quantity: 1 })), requires, produces: produces.map(name => ({ feature: { name } })), bracket,
});

function setup() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(read("cloudflare-worker/schema.sql"));
  sql.exec(`
    INSERT INTO players (id, name, playgroup_user_id, active) VALUES (1, 'Ann', 11, 1), (2, 'Bob', 12, 1);
    INSERT INTO decks (id, player_id, name, baseline_power, decklist_url) VALUES
      (1, 1, 'Combo Deck', 2.6, 'https://archidekt.com/decks/101/combo'),
      (2, 2, 'Fair Deck', 2.5, 'https://archidekt.com/decks/102'),
      (3, 2, 'No List', 2.4, NULL);`);
  const stmt = q => {
    let args = [];
    const go = () => {
      // D1 numbers ?1 parameters; node:sqlite takes them by position.
      const s = sql.prepare(q);
      return s;
    };
    const api = {
      bind: (...a) => { args = a; return api; },
      all: async () => ({ results: go().all(...args) }),
      first: async () => go().get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(go().run(...args).changes) } }),
    };
    return api;
  };
  const world = {
    lists: { 101: archidekt([row("A"), row("B")]), 102: archidekt([row("Bear")]) },
    combos: { A: [variant(["A", "B"], ["Infinite mana"], 1)] },
    spellbookUp: true, calls: [],
  };
  const fetch = async (url, init = {}) => {
    world.calls.push(url);
    const m = /archidekt\.com\/api\/decks\/(\d+)\//.exec(url);
    if (m) return world.lists[m[1]] ? reply(200, world.lists[m[1]]) : reply(404, {});
    if (url.includes("find-my-combos")) {
      if (!world.spellbookUp) return reply(503, {});
      const names = JSON.parse(init.body).main.map(c => c.card);
      return reply(200, { next: null, results: { included: names.flatMap(n => world.combos[n] || []) } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const ctx = vm.createContext({
    fetch, console: { error() {}, log() {} }, URL, URLSearchParams, Response, Request, Headers, AbortSignal, crypto: globalThis.crypto,
    TextEncoder, TextDecoder, setTimeout, clearTimeout, structuredClone, btoa, atob,
  });
  const names = ["refreshBracketChecks", "readBracketChecks", "computePlayersData", "handleBracketCheck", "handleTableWrite", "parseArchidektList",
    "bracketFloor", "bracketFacts", "applyBracketFloor", "archidektDeckIdFromUrl", "readBracketCheck", "FAST_MANA"];
  vm.runInContext(read("cloudflare-worker/relay.js").replace("export default {", "const __worker = {") +
    `\nconst getCurrentSeasonIdReal = getCurrentSeasonId; getCurrentSeasonId = async () => 1;\nObject.assign(globalThis, { ${names.join(", ")} });`, ctx);
  const env = { DB: { prepare: stmt, batch: async list => Promise.all(list.map(s => s.run())) }, DECK_CACHE: { get: async () => null, put: async () => {} } };
  const waits = [];
  const exec = { waitUntil: p => waits.push(p) };
  const deck = async id => plain((await ctx.computePlayersData(env)).players.flatMap(p => p.decks).find(d => d.id === id));
  const post = body => ({ json: async () => body });
  const age = () => sql.exec("UPDATE deck_bracket_checks SET attempted_at = datetime('now', '-3 days')");
  return { ctx, env, sql, world, deck, post, exec, waits, age };
}

test("a deck with an infinite two-card combo is raised to bracket 4, and drops back when it's cut", async () => {
  const s = setup();
  let d = await s.deck(1);
  assert.deepEqual([d.power, d.bracket, d.bracketCheck.status], [2.6, null, "waiting"]);

  await s.ctx.refreshBracketChecks(s.env, null, 20);
  d = await s.deck(1);
  assert.deepEqual([d.power, d.bracket, d.bracketPending, d.bracketCheck.raisedFrom, d.bracketCheck.floor], [4, 4, true, 2, 4]);
  assert.deepEqual(d.bracketCheck.combos[0].cards, ["A", "B"]);
  assert.equal(s.sql.prepare("SELECT bracket FROM decks WHERE id = 1").get().bracket, null, "nothing written to the deck itself");

  const fair = await s.deck(2);
  assert.deepEqual([fair.power, fair.bracket, fair.bracketCheck.floor, fair.bracketCheck.raisedFrom], [2.5, null, 1, null]);
  assert.equal((await s.deck(3)).bracketCheck.status, "no-list");

  s.world.lists[101] = archidekt([row("A")]);
  s.world.combos = {};
  s.age();
  await s.ctx.refreshBracketChecks(s.env, null, 20);
  d = await s.deck(1);
  assert.deepEqual([d.power, d.bracket, d.bracketCheck.raisedFrom], [2.6, null, null]);
});

test("a deck already at or above its floor keeps its own power", async () => {
  const { ctx } = setup();
  const at = (o, l, p, floor) => { const r = ctx.applyBracketFloor({ bracket_override: o, last_logged_bracket: l, computed_power: p }, { floor }); return [r.bracket_override, r.bracket_raised_from]; };
  assert.deepEqual(at(null, 4, 4.6, 4), [null, null]);
  assert.deepEqual(at(5, 3, 3.6, 4), [5, null]);
  assert.deepEqual(at(2, 2, 2.6, 4), [4, 2]);
  assert.deepEqual(at(null, null, 3, 4), [4, 3]);
  assert.deepEqual(at(null, 2, 2.6, null), [null, null]);
});

test("only two-card combos that go infinite count, whatever bracket Spellbook gives them", () => {
  const { ctx } = setup();
  const floor = (produces, bracket) => ctx.bracketFloor(ctx.bracketFacts([], [{ cards: ["A", "B"], produces, bracket, url: "" }]));
  assert.equal(floor(["Infinite damage"], 1), 4, "even one that needs setup");
  assert.equal(floor(["Near-infinite lifegain"], null), 4);
  assert.equal(floor(["Target opponent loses the game"], 4), 1);
  assert.equal(floor(["Lock"], 3), 1);
  assert.equal(floor(["Draw a card"], null), 1);
});

test("Game Changer and fast-mana counts set the floor; land denial and extra turns are only reported", () => {
  const { ctx } = setup();
  const list = (n, name = i => `GC ${i}`) => Array.from({ length: n }, (_, i) => ({ name: name(i), gameChanger: true }));
  const fast = [...ctx.FAST_MANA];
  const floor = cards => ctx.bracketFloor(ctx.bracketFacts(cards, []));
  assert.deepEqual([0, 1, 3, 4, 6, 7].map(n => floor(list(n))), [1, 3, 3, 4, 4, 5]);
  assert.deepEqual([1, 3, 4].map(n => floor(list(n, i => fast[i]))), [4, 4, 5]);
  const facts = plain(ctx.bracketFacts([{ name: "Price of Glory", massLandDenial: true }, { name: "Time Warp", extraTurn: true }, { name: "Temporal Mastery", extraTurn: true }], []));
  assert.equal(ctx.bracketFloor(facts), 1);
  assert.deepEqual(facts.review.map(r => r.kind), ["massLandDenial", "extraTurns"]);
  assert.equal(ctx.bracketFacts([{ name: "Time Warp", extraTurn: true }], []).review.length, 0);
});

test("the relay's and the page's fast-mana lists are the same", () => {
  assert.deepEqual([...setup().ctx.FAST_MANA], [...require("../deck-builder.js").FAST_MANA]);
});

test("cards outside the deck don't count", () => {
  const { ctx } = setup();
  const out = plain(ctx.parseArchidektList(archidekt([row("In"), row("Maybe", ["Maybeboard", "Creature"], GC), row("Side", ["Sideboard"], GC), row("Cut", ["Cut list"], GC), { ...row("Gone"), deletedAt: "2026-01-01" }])));
  assert.deepEqual(out.cards.map(c => c.name), ["The Commander", "In"]);
  assert.deepEqual(out.commanders, ["The Commander"]);
});

test("only real Archidekt deck links are read", () => {
  const { ctx } = setup();
  assert.equal(ctx.archidektDeckIdFromUrl("https://archidekt.com/decks/18934202/zada_copycat"), 18934202);
  for (const bad of [null, "", "https://moxfield.com/decks/abc", "https://evil.com/?https://archidekt.com/decks/1", "https://archidekt.com.evil.com/decks/1", "https://archidekt.com/decks/abc"]) {
    assert.equal(ctx.archidektDeckIdFromUrl(bad), null, String(bad));
  }
});

test("a failed check keeps the last good floor, and never passes for a clean one", async () => {
  const s = setup();
  s.world.spellbookUp = false;
  await s.ctx.refreshBracketChecks(s.env, null, 20);
  let d = await s.deck(1);
  assert.deepEqual([d.power, d.bracketCheck.status, d.bracketCheck.floor], [2.6, "failed", null]);

  s.world.spellbookUp = true; s.age();
  await s.ctx.refreshBracketChecks(s.env, null, 20);
  s.world.spellbookUp = false; s.age();
  await s.ctx.refreshBracketChecks(s.env, null, 20);
  d = await s.deck(1);
  assert.deepEqual([d.power, d.bracketCheck.status, d.bracketCheck.floor], [4, "failed", 4]);

  // A new link is a different list: the old result no longer applies.
  s.sql.exec("UPDATE decks SET decklist_url = 'https://archidekt.com/decks/102' WHERE id = 1");
  assert.deepEqual([(await s.deck(1)).power, (await s.deck(1)).bracketCheck.status], [2.6, "waiting"]);
  await s.ctx.refreshBracketChecks(s.env, null, 20);
  assert.deepEqual([(await s.deck(1)).bracketCheck.status, (await s.deck(1)).bracketCheck.floor], ["failed", null]);
});

test("without the table, /players still answers", async () => {
  const s = setup();
  s.sql.exec("DROP TABLE deck_bracket_checks");
  assert.equal((await s.deck(1)).power, 2.6);
});

test("the pod check judges a picked combo deck at bracket 4", async () => {
  const s = setup();
  const op = async (body, playerId) => JSON.parse(await (await s.ctx.handleTableWrite(s.post(body), s.env, s.exec, { playerId })).text());
  for (const [p, d] of [[1, 1], [2, 2]]) {
    await op({ op: "seat", playerId: p }, p);
    await op({ op: "pick", playerId: p, deckId: d }, p);
  }
  const v = await op({ op: "check" }, 1);
  assert.equal(v.check.passed, false);
  assert.deepEqual(v.check.entries.map(e => [e.playerId, e.compatible, e.overBy]), [[1, false, 0.5], [2, true, 0]]);
  assert.equal(v.check.bracketUncheckedCount, 0);
  await Promise.all(s.waits);

  // Checked minutes ago: judging again doesn't read the lists again.
  const calls = s.world.calls.length;
  await op({ op: "check" }, 1);
  assert.equal(s.world.calls.length, calls);

  // A deck with no list still plays, and the verdict says it wasn't checked.
  await op({ op: "pick", playerId: 2, deckId: 3 }, 2);
  assert.equal((await op({ op: "check" }, 1)).check.bracketUncheckedCount, 1);
});

test("POST /decks/bracket-check: one deck stored, or new lists without storing", async () => {
  const s = setup();
  const go = async body => { const r = await s.ctx.handleBracketCheck(s.post(body), s.env); return [r.status, JSON.parse(await r.text())]; };
  assert.deepEqual(await go({ deckId: 1 }), [200, { ok: true, floor: 4 }]);
  assert.equal((await s.deck(1)).power, 4);
  assert.equal((await go({ deckId: 3 }))[0], 400);
  assert.equal((await go({ deckId: 99 }))[0], 400);
  const [status, body] = await go({ urls: ["https://archidekt.com/decks/102", "https://archidekt.com/decks/999", "https://moxfield.com/decks/x"] });
  assert.equal(status, 200);
  assert.deepEqual(Object.values(body.results).map(r => [r.status, r.floor]), [["ok", 1], ["failed", null], ["failed", null]]);
  assert.equal(s.sql.prepare("SELECT COUNT(*) n FROM deck_bracket_checks").get().n, 1);
  for (const bad of [null, {}, { urls: [] }, { urls: Array.from({ length: 6 }, (_, i) => `https://archidekt.com/decks/${i}`) }]) assert.equal((await go(bad))[0], 400);
});

test("a deck linked in the Decks tab is checked from that list, and playgroup.gg's link wins", async () => {
  const s = setup();
  s.sql.exec("INSERT INTO deck_archidekt_links (deck_id, decklist_url) VALUES (3, 'https://archidekt.com/decks/101'), (2, 'https://archidekt.com/decks/101')");
  assert.equal((await s.deck(3)).bracketCheck.status, "waiting");
  await s.ctx.refreshBracketChecks(s.env, null, 20);
  const d = await s.deck(3);
  assert.deepEqual([d.power, d.bracketCheck.status, d.bracketCheck.floor, d.bracketCheck.raisedFrom], [4, "ok", 4, 2]);
  assert.equal((await s.deck(2)).bracketCheck.floor, 1, "read from its playgroup.gg list");
  const r = await s.ctx.handleBracketCheck(s.post({ deckId: 3 }), s.env);
  assert.equal(r.status, 200);

  // Linked to another deck: the old result no longer counts.
  s.sql.exec("UPDATE deck_archidekt_links SET decklist_url = 'https://archidekt.com/decks/102' WHERE deck_id = 3");
  const moved = await s.deck(3);
  assert.deepEqual([moved.power, moved.bracketCheck.status], [2.4, "waiting"]);
});

test("the link migration makes schema.sql's table, and skips decks that don't exist", () => {
  const s = setup();
  const cols = () => JSON.stringify(s.sql.prepare("PRAGMA table_info(deck_archidekt_links)").all());
  const want = cols();
  s.sql.exec("DROP TABLE deck_archidekt_links");
  s.sql.exec(read("cloudflare-worker/migration_2027_01_deck_archidekt_links.sql"));
  assert.equal(cols(), want);
  assert.deepEqual(s.sql.prepare("SELECT deck_id FROM deck_archidekt_links").all().map(r => r.deck_id), [1, 3]);
});
