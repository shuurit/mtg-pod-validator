// POST /players/active on the relay (cloudflare-worker/relay.js): the
// admin's switch, and adding a playgroup.gg member the app doesn't have yet.
// Real schema.sql in memory and a fake playgroup.gg; handlers pulled out of
// relay.js by source, as in my-decks-relay.test.js.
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

function d1(db) {
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...params) ?? null,
    run: async () => {
      const r = db.prepare(sql).run(...params);
      return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
    },
  });
  return { prepare: sql => stmt(sql) };
}

function setup({ membersStatus = 200 } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(DIR, "schema.sql"), "utf8"));
  db.prepare(`INSERT INTO players (id, name, playgroup_username, playgroup_user_id, active, is_admin) VALUES
    (1, 'Ana', 'ana_pg', 101, 1, 1), (2, 'Ben', 'ben_pg', 102, 0, 0)`).run();
  const members = [
    { user_id: 101, username: "ana_pg" }, { user_id: 102, username: "ben_pg" },
    { user_id: 103, username: "Newbie" }, { user_id: 104, username: "Ben" },
  ];
  const ctx = {
    Number, JSON, Error, PLAYGROUP_ID: 1,
    jsonResponse: (body, status = 200) => ({ body, status }),
    pgFetch: async () => ({ ok: membersStatus < 400, status: membersStatus, json: async () => members }),
  };
  vm.createContext(ctx);
  vm.runInContext(["isAdmin", "handlePlayerActiveWrite", "addPlaygroupMember"].map(source).join("\n"), ctx);
  const env = { DB: d1(db) };
  const post = (body, playerId = 1) => ctx.handlePlayerActiveWrite({ json: async () => body }, env, { playerId });
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM players").get().n;
  return { db, post, count };
}

test("switching on a new playgroup.gg member adds them as an active player", async () => {
  const { db, post } = setup();
  const res = await post({ playgroupUserId: 103, active: true });
  assert.equal(res.status, 201);
  assert.equal(res.body.name, "Newbie");
  const row = db.prepare("SELECT * FROM players WHERE playgroup_user_id = 103").get();
  assert.deepEqual([row.id, row.name, row.playgroup_username, row.active, row.is_admin], [res.body.playerId, "Newbie", "Newbie", 1, 0]);
  // And they're an ordinary player from then on.
  assert.equal((await post({ playerId: row.id, active: false })).status, 200);
  assert.equal(db.prepare("SELECT active FROM players WHERE id = ?").get(row.id).active, 0);
});

test("a member who already has a player row is switched on, not added twice", async () => {
  const { db, post, count } = setup();
  const res = await post({ playgroupUserId: 102, active: true });
  assert.equal(res.body.playerId, 2);
  assert.equal(db.prepare("SELECT active FROM players WHERE id = 2").get().active, 1);
  assert.equal(count(), 2);
});

test("nobody is added for a non-admin, a stranger, a taken name or a playgroup.gg failure", async () => {
  const t = setup();
  assert.equal((await t.post({ playgroupUserId: 103, active: true }, 2)).status, 403);
  assert.equal((await t.post({ playgroupUserId: 999, active: true })).status, 400);
  assert.equal((await t.post({ playgroupUserId: 104, active: true })).status, 409);
  assert.equal((await t.post({ playgroupUserId: 103, active: false })).status, 400);
  assert.equal(t.count(), 2);
  const down = setup({ membersStatus: 500 });
  assert.equal((await down.post({ playgroupUserId: 103, active: true })).status, 502);
  assert.equal(down.count(), 2);
});
