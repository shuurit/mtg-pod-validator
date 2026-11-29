// The #pod_rules mirror (cloudflare-worker/relay.js syncPodRulesChannel):
// archidekt-trading-app's /api/internal/pod-rules/list copied into
// pod_rules_messages, writing only what changed. Real schema.sql in memory,
// a fake trading app; the function is pulled out of relay.js by source.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

const DIR = path.join(__dirname, "..", "cloudflare-worker");
const RELAY = fs.readFileSync(path.join(DIR, "relay.js"), "utf8");
function source(name) {
  const start = RELAY.search(new RegExp(`^(async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `${name} not found in relay.js`);
  return RELAY.slice(start, RELAY.indexOf("\n}\n", start) + 2);
}

function setup(messages) {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(DIR, "schema.sql"), "utf8"));
  const writes = [];
  const state = { messages, calls: 0 };
  const stmt = (sql, params = []) => ({
    sql, params,
    bind: (...p) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => db.prepare(sql).run(...params),
  });
  const ctx = {
    Map, Set, Object, JSON, Error, console,
    AbortSignal: { timeout: () => undefined },
    ARCHIDEKT_TRADING_APP_BASE_URL: "https://trading.example",
    POD_VOTE_TIMEOUT_MS: 1000,
    POD_RULES_SYNC_MIN_AGE_MINUTES: 30,
    fetch: async (url, init) => {
      state.calls++;
      if (state.handle && !url.endsWith("/list")) return state.handle(url.split("/").pop(), JSON.parse(init.body));
      assert.equal(url, "https://trading.example/api/internal/pod-rules/list");
      assert.equal(init.headers["X-Pod-Vote-Key"], "k");
      return { ok: true, status: 200, json: async () => ({ ok: true, channelId: "c1", botUserId: "bot1", messages: state.messages }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(["syncPodRulesChannel", "renderHouseRule", "podRulesCall", "publishPodRules"].map(source).join("\n"), ctx);
  vm.runInContext(RELAY.match(/^const POD_RULES_HEADER = .*;$/m)[0].replace(/^const /, "var "), ctx);
  const env = {
    POD_VOTE_KEY: "k",
    DB: {
      prepare: sql => stmt(sql),
      batch: async list => {
        for (const s of list) {
          writes.push(s.sql.trim().split(/\s+/)[0]);
          db.prepare(s.sql).run(...s.params);
        }
      },
    },
  };
  return { ctx, env, db, writes, state };
}

const msg = (id, content, extra = {}) => ({
  id, authorId: "u1", authorName: "Shuurit", authorIsBot: false, authorIsThisBot: false,
  content, embeds: [], attachments: 0, pinned: false, createdAt: "t", editedAt: null, ...extra,
});

test("copies the channel in order, then writes only what changed, and drops deleted messages", async () => {
  const t = setup([msg("1", "Rule 1: no Sol Ring"), msg("2", "Rule 2: proxies ok", { authorIsThisBot: true, authorIsBot: true })]);
  assert.equal(await t.ctx.syncPodRulesChannel(t.env), true);
  const rows = t.db.prepare("SELECT message_id, position, content, author_is_this_bot FROM pod_rules_messages ORDER BY position").all();
  assert.deepEqual(rows.map(r => [r.message_id, r.position, r.content, r.author_is_this_bot]), [["1", 0, "Rule 1: no Sol Ring", 0], ["2", 1, "Rule 2: proxies ok", 1]]);
  assert.deepEqual({ ...t.db.prepare("SELECT channel_id, bot_user_id FROM pod_rules_channel").get() }, { channel_id: "c1", bot_user_id: "bot1" });

  // Within 30 minutes it doesn't re-read at all.
  assert.equal(await t.ctx.syncPodRulesChannel(t.env), false);
  assert.equal(t.state.calls, 1);

  // Forced: one edit, one deletion, nothing else rewritten.
  t.writes.length = 0;
  t.state.messages = [msg("2", "Rule 2: proxies ok, max 5", { authorIsThisBot: true, authorIsBot: true, editedAt: "t2" })];
  await t.ctx.syncPodRulesChannel(t.env, { force: true });
  assert.deepEqual(t.writes, ["DELETE", "INSERT", "INSERT"]);
  assert.deepEqual(t.db.prepare("SELECT message_id, content FROM pod_rules_messages").all().map(r => [r.message_id, r.content]), [["2", "Rule 2: proxies ok, max 5"]]);
});

test("without POD_VOTE_KEY it does nothing", async () => {
  const t = setup([msg("1", "x")]);
  assert.equal(await t.ctx.syncPodRulesChannel({ ...t.env, POD_VOTE_KEY: undefined }), false);
  assert.equal(t.state.calls, 0);
});

// A fake #pod_rules: message id -> content, in posting order.
function fakeChannel(t) {
  const channel = new Map();
  let next = 600000;
  const log = [];
  t.state.handle = (route, body) => {
    log.push(route);
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (route === "post") { const id = String(next++); channel.set(id, body.content); return reply(200, { ok: true, messageId: id }); }
    if (route === "edit") return channel.has(body.messageId) ? (channel.set(body.messageId, body.content), reply(200, { ok: true })) : reply(404, { gone: true });
    if (route === "delete") { channel.delete(body.messageId); return reply(200, { ok: true }); }
  };
  return { channel, log };
}

test("publishPodRules posts nothing until publishing is switched on", async () => {
  const t = setup([]);
  const { log } = fakeChannel(t);
  t.db.exec(fs.readFileSync(path.join(DIR, "migration_2026_11_house_rules.sql"), "utf8").split("ALTER TABLE")[0].replace(/CREATE TABLE house_rules[\s\S]*?\);/, ""));
  assert.equal(await t.ctx.publishPodRules(t.env), null);
  t.db.prepare("INSERT INTO pod_rules_channel (id, channel_id, bot_user_id, synced_at) VALUES (1, 'c1', 'bot1', 'now')").run();
  assert.equal(await t.ctx.publishPodRules(t.env), null);
  assert.deepEqual(log, []);
});

test("publishPodRules posts the header and every rule in order, then only what changed", async () => {
  const t = setup([]);
  const { channel, log } = fakeChannel(t);
  const insert = fs.readFileSync(path.join(DIR, "migration_2026_11_house_rules.sql"), "utf8").match(/INSERT INTO house_rules[\s\S]*?;\n/)[0];
  t.db.exec(insert);
  t.db.prepare("INSERT INTO pod_rules_channel (id, channel_id, bot_user_id, synced_at, publishing) VALUES (1, 'c1', 'bot1', 'now', 1)").run();

  assert.deepEqual({ ...(await t.ctx.publishPodRules(t.env)) }, { posted: 11, edited: 0, deleted: 0 });
  const posted = [...channel.values()];
  assert.match(posted[0], /^📜 \*\*Pod Rules\*\*/);
  assert.equal(posted[1].slice(0, 20), "• **Voting:** Pod de");
  assert.match(posted[1], /any rule except Banned cards can be voted on again/);
  assert.equal(posted[10], "• **Season opt-out:** Pod members can opt out at the beginning of a season but they will not participate for prizing.(Top 3)");
  assert.ok(posted.every(c => c.length <= 2000));
  assert.equal(t.db.prepare("SELECT locked FROM house_rules WHERE name = 'Banned cards'").get().locked, 1);

  // Nothing changed: no Discord calls.
  log.length = 0;
  assert.deepEqual({ ...(await t.ctx.publishPodRules(t.env)) }, { posted: 0, edited: 0, deleted: 0 });
  assert.deepEqual(log, []);

  // A change edits that one message; a removal deletes its message.
  t.db.prepare("UPDATE house_rules SET text = 'Scoop any time.' WHERE name = 'Scooping'").run();
  t.db.prepare("UPDATE house_rules SET status = 'removed' WHERE name = '1v1 games'").run();
  assert.deepEqual({ ...(await t.ctx.publishPodRules(t.env)) }, { posted: 0, edited: 1, deleted: 1 });
  assert.ok([...channel.values()].includes("• **Scooping:** Scoop any time."));
  assert.ok(![...channel.values()].some(c => c.includes("1v1s do not count")));
  assert.equal(channel.size, 10);

  // A rule's message deleted by hand is posted again.
  const scoopId = t.db.prepare("SELECT discord_message_id AS id FROM house_rules WHERE name = 'Scooping'").get().id;
  channel.delete(scoopId);
  t.db.prepare("UPDATE house_rules SET text = 'Scoop at sorcery speed.' WHERE name = 'Scooping'").run();
  assert.deepEqual({ ...(await t.ctx.publishPodRules(t.env)) }, { posted: 1, edited: 0, deleted: 0 });
});
