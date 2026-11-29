// Pod Proposals voted on as Discord polls (cloudflare-worker/relay.js):
// posting a proposal's poll and DMs through archidekt-trading-app's
// /api/internal/pod-vote/*, copying the poll's voters into proposal_votes,
// and ending the poll once settleProposals decides it. Real schema.sql in
// memory and a fake trading app; handlers pulled out of relay.js by source,
// as in my-decks-relay.test.js.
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
function constant(name) {
  const m = RELAY.match(new RegExp(`^const ${name} = .*;$`, "m"));
  assert.ok(m, `${name} not found in relay.js`);
  return m[0].replace(/^const /, "var ");
}

function d1(db) {
  const stmt = (sql, params = []) => ({
    sql,
    params,
    bind: (...p) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => {
      const r = db.prepare(sql).run(...params);
      return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
    },
  });
  return {
    prepare: sql => stmt(sql),
    batch: async list => {
      db.exec("BEGIN");
      try {
        for (const s of list) db.prepare(s.sql).run(...s.params);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

const FUNCTIONS = [
  "proposalMajority", "settleProposals", "computeProposalsData", "isAdmin", "loadProposal",
  "cleanProposalText", "cleanProposalPoints", "createProposal", "voteOnProposal", "reopenProposal",
  "podVoteCall", "sqlTimeMs", "proposalMembers", "formatProposalPollMessage", "buildProposalDiscordPost",
  "postProposalToDiscord", "syncProposalPolls", "formatProposalResult", "closeDecidedProposalPolls",
  "runProposalPollSync",
];
const CONSTANTS = [
  "APP_URL", "PROPOSAL_VOTING_DAYS", "PROPOSAL_TITLE_MAX", "PROPOSAL_POINT_MAX", "PROPOSAL_POINTS_PER_SIDE_MAX",
  "FORMER_PLAYER", "POD_VOTE_TIMEOUT_MS", "DISCORD_MESSAGE_MAX",
];

// A fake Tonk Tonk: polls by message id, each with its Discord voters.
function setup({ failCreate = false } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(DIR, "schema.sql"), "utf8"));
  db.prepare(`INSERT INTO players (id, name, playgroup_user_id, discord_user_id, active) VALUES
    (1, 'Ana', 101, '9001', 1), (2, 'Ben', 102, '9002', 1), (3, 'Cy', 103, '9003', 1),
    (4, 'Dee', 104, NULL, 1), (5, 'Old', 105, '9005', 0)`).run();
  const calls = [];
  const polls = new Map();
  let nextMessage = 700;
  const handlers = {
    create: () => {
      if (failCreate) return [502, { error: "Discord down" }];
      const id = String(nextMessage++);
      polls.set(id, { yes: [], no: [], closed: null });
      return [200, { ok: true, channelId: "1471954892682825849", messageId: id, jumpUrl: `https://discord.com/channels/1/1471954892682825849/${id}` }];
    },
    voters: body => {
      const poll = polls.get(body.messageId);
      return poll ? [200, { ok: true, yes: poll.yes, no: poll.no, finalized: !!poll.closed }] : [404, { error: "gone", gone: true }];
    },
    close: body => {
      polls.get(body.messageId).closed = body.resultText;
      return [200, { ok: true, expired: true }];
    },
    notify: body => [200, { ok: true, sent: body.discordIds.filter(id => id !== "9002"), failed: [{ discordId: "9002", error: "DMs closed" }] }],
  };
  const ctx = {
    URL, Set, Map, Number, Math, String, Array, JSON, Object, Promise, RegExp, Date, Error,
    console: { log() {}, error() {} },
    AbortSignal: { timeout: () => undefined },
    ARCHIDEKT_TRADING_APP_BASE_URL: "https://trading.example",
    // The #pod_rules mirror has its own test (pod-rules-mirror-relay.test.js).
    syncPodRulesChannel: async () => false,
    publishPodRules: async () => null,
    fetch: async (url, init) => {
      const route = url.replace("https://trading.example/api/internal/pod-vote/", "");
      const body = JSON.parse(init.body);
      calls.push({ route, headers: init.headers, body });
      const [status, answer] = handlers[route](body);
      return { ok: status < 400, status, json: async () => answer };
    },
  };
  vm.createContext(ctx);
  vm.runInContext([...CONSTANTS.map(constant), ...FUNCTIONS.map(source)].join("\n"), ctx);
  const env = { DB: d1(db), POD_VOTE_KEY: "k" };
  return { ctx, env, db, calls, polls };
}

async function propose(t, playerId = 1, extra = {}) {
  const body = { kind: "rule", title: "No more Sol Ring", out: ["Sol Ring is legal"], in: ["Sol Ring is banned"], ...extra };
  const res = await t.ctx.createProposal(t.env, { playerId }, body);
  assert.ok(res.ok, res.error);
  await t.ctx.postProposalToDiscord(t.env, res.announce);
  return res.announce;
}
// Objects made inside the vm context have its own Object prototype.
const plain = v => JSON.parse(JSON.stringify(v));
const row = (t, id) => t.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id);
const votes = (t, id) => t.db.prepare("SELECT player_id, vote FROM proposal_votes WHERE proposal_id = ? ORDER BY player_id").all(id).map(r => [r.player_id, r.vote]);

test("a new proposal is posted as a poll in the vote channel and every active member is DMed", async () => {
  const t = setup();
  const id = await propose(t);
  const create = t.calls.find(c => c.route === "create");
  assert.equal(create.headers["X-Pod-Vote-Key"], "k");
  assert.equal(create.body.question, "No more Sol Ring");
  assert.match(create.body.content, /\*\*Out:\*\*\n• Sol Ring is legal\n\*\*In:\*\*\n• Sol Ring is banned/);
  assert.match(create.body.content, /3 of 4 active players voting Yes/);
  assert.ok(create.body.durationHours >= 167 && create.body.durationHours <= 168);

  const p = row(t, id);
  assert.equal(p.discord_message_id, "700");
  assert.equal(p.discord_url, "https://discord.com/channels/1/1471954892682825849/700");

  const notify = t.calls.find(c => c.route === "notify");
  // Active members with a linked Discord account; never the inactive one.
  assert.deepEqual(notify.body.discordIds, ["9001", "9002", "9003"]);
  assert.equal(notify.body.voteUrl, p.discord_url);
  assert.equal(notify.body.inDiscord, true);
  const logged = t.db.prepare("SELECT player_id, status, error FROM proposal_notifications ORDER BY player_id").all();
  assert.deepEqual(logged.map(r => [r.player_id, r.status, r.error]), [[1, "sent", null], [2, "failed", "DMs closed"], [3, "sent", null]]);
});

test("an idea's poll text leaves the pros and cons in the app", async () => {
  const t = setup();
  await propose(t, 1, { kind: "idea", out: [], in: [], pro: ["Faster games"], con: ["Less fun"] });
  const content = t.calls.find(c => c.route === "create").body.content;
  assert.doesNotMatch(content, /Faster games|Less fun/);
  assert.match(content, /Idea/);
});

test("an over-long rule is trimmed to fit one Discord message", async () => {
  const t = setup();
  const long = Array.from({ length: 8 }, (_, i) => `${i} ${"x".repeat(190)}`);
  await propose(t, 1, { out: long, in: long });
  const content = t.calls.find(c => c.route === "create").body.content;
  assert.ok(content.length <= 2000, String(content.length));
  assert.match(content, /the rest is in the app/);
  assert.match(content, /Voting closes <t:\d+:R>/);
});

test("an anonymous proposal gets no poll -- only DMs pointing at the app", async () => {
  const t = setup();
  const id = await propose(t, 1, { anonymous: true });
  assert.ok(!t.calls.some(c => c.route === "create"));
  assert.equal(row(t, id).discord_message_id, null);
  const notify = t.calls.find(c => c.route === "notify");
  assert.equal(notify.body.inDiscord, false);
  assert.equal(notify.body.voteUrl, t.ctx.APP_URL);
  // ...and it's still voted on in the app.
  assert.deepEqual(plain(await t.ctx.voteOnProposal(t.env, { playerId: 1 }, { proposalId: id, vote: "yes" })), { ok: true });
});

test("with no POD_VOTE_KEY nothing goes to Discord and the app votes as before", async () => {
  const t = setup();
  t.env.POD_VOTE_KEY = undefined;
  const id = await propose(t);
  assert.equal(t.calls.length, 0);
  assert.deepEqual(plain(await t.ctx.voteOnProposal(t.env, { playerId: 1 }, { proposalId: id, vote: "yes" })), { ok: true });
});

test("if the poll can't be posted the proposal stays app-voted and nobody is DMed a dead link", async () => {
  const t = setup({ failCreate: true });
  const id = await propose(t);
  assert.equal(row(t, id).discord_message_id, null);
  assert.ok(!t.calls.some(c => c.route === "notify"));
  assert.deepEqual(plain(await t.ctx.voteOnProposal(t.env, { playerId: 2 }, { proposalId: id, vote: "no" })), { ok: true });
});

test("a polled proposal can't be voted on in the app", async () => {
  const t = setup();
  const id = await propose(t);
  const res = await t.ctx.voteOnProposal(t.env, { playerId: 1 }, { proposalId: id, vote: "yes" });
  assert.equal(res.status, 409);
  assert.deepEqual(votes(t, id), []);
});

test("the sync copies Discord's voters into the app, including a vote taken back", async () => {
  const t = setup();
  const id = await propose(t);
  const poll = t.polls.get("700");
  // A voter not linked to any player is skipped.
  poll.yes = ["9001", "123456789"];
  poll.no = ["9002"];
  assert.equal(await t.ctx.syncProposalPolls(t.env), 1);
  assert.deepEqual(votes(t, id), [[1, "yes"], [2, "no"]]);

  poll.yes = [];
  poll.no = ["9002", "9001"];
  await t.ctx.syncProposalPolls(t.env);
  assert.deepEqual(votes(t, id), [[1, "no"], [2, "no"]]);

  const board = await t.ctx.computeProposalsData(t.env, { playerId: 1 });
  const p = board.proposals.find(x => x.id === id);
  assert.equal(p.myVote, "no");
  assert.deepEqual(plain(p.tally), { yes: 0, no: 2, waiting: 2 });
  assert.equal(p.discordUrl, "https://discord.com/channels/1/1471954892682825849/700");
});

test("minAgeSeconds skips a poll that was just synced", async () => {
  const t = setup();
  await propose(t);
  t.calls.length = 0;
  assert.equal(await t.ctx.syncProposalPolls(t.env, { minAgeSeconds: 60 }), 0);
  assert.ok(!t.calls.some(c => c.route === "voters"));
});

test("a majority in Discord passes it, and the poll is ended with the result posted under it", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").yes = ["9001", "9002", "9003"];
  await t.ctx.runProposalPollSync(t.env);

  const p = row(t, id);
  assert.equal(p.status, "trial");
  assert.ok(p.discord_closed_at);
  assert.match(t.polls.get("700").closed, /^\*\*No more Sol Ring\*\*\n✅ \*\*Passed\*\* \(3 yes · 0 no\)\. It starts as a 4-game trial/);

  // Closing again is a no-op.
  t.calls.length = 0;
  assert.equal(await t.ctx.closeDecidedProposalPolls(t.env), 0);
  assert.ok(!t.calls.some(c => c.route === "close"));
});

test("a vote that runs out of time without a majority is shelved and its poll closed", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").no = ["9001"];
  t.db.prepare("UPDATE proposals SET voting_closes_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(row(t, id).status, "shelved");
  assert.match(t.polls.get("700").closed, /⌛ \*\*No majority in 7 days\*\* \(0 yes · 1 no\)/);
});

test("reopening a shelved proposal posts a fresh poll and DMs again", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").no = ["9001", "9002", "9003"];
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(row(t, id).shelved_reason, "majority_no");
  assert.match(t.polls.get("700").closed, /❌ \*\*Rejected\*\*/);

  const res = await t.ctx.reopenProposal(t.env, { playerId: 1 }, { proposalId: id });
  assert.equal(res.announce, id);
  await t.ctx.postProposalToDiscord(t.env, res.announce);
  const p = row(t, id);
  assert.equal(p.status, "open");
  assert.equal(p.discord_message_id, "701");
  assert.equal(p.discord_closed_at, null);
  assert.deepEqual(votes(t, id), []);
  assert.equal(t.calls.filter(c => c.route === "notify").length, 2);
});

test("a deleted poll stops being re-read but keeps its last votes", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").yes = ["9001"];
  await t.ctx.syncProposalPolls(t.env);
  t.polls.delete("700");
  t.db.prepare("UPDATE proposals SET discord_synced_at = datetime('now', '-1 hour') WHERE id = ?").run(id);
  assert.equal(await t.ctx.syncProposalPolls(t.env), 0);
  assert.deepEqual(votes(t, id), [[1, "yes"]]);
  t.calls.length = 0;
  await t.ctx.syncProposalPolls(t.env, { minAgeSeconds: 60 });
  assert.ok(!t.calls.some(c => c.route === "voters"));
});
