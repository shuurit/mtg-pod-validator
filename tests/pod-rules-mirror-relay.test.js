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
  });
  const ctx = {
    Map, Set, Object, JSON, Error, console,
    AbortSignal: { timeout: () => undefined },
    ARCHIDEKT_TRADING_APP_BASE_URL: "https://trading.example",
    POD_VOTE_TIMEOUT_MS: 1000,
    POD_RULES_SYNC_MIN_AGE_MINUTES: 30,
    fetch: async (url, init) => {
      state.calls++;
      assert.equal(url, "https://trading.example/api/internal/pod-rules/list");
      assert.equal(init.headers["X-Pod-Vote-Key"], "k");
      return { ok: true, status: 200, json: async () => ({ ok: true, channelId: "c1", botUserId: "bot1", messages: state.messages }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(source("syncPodRulesChannel"), ctx);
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
