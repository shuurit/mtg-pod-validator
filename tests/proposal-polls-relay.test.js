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
  "runProposalPollSync", "applyProposalRuleChange", "settleProposalTeamBattle",
  "dueReminderStage", "runProposalReminders", "editHouseRuleWording",
];
const CONSTANTS = [
  "APP_URL", "PROPOSAL_VOTING_DAYS", "PROPOSAL_TITLE_MAX", "PROPOSAL_POINT_MAX", "PROPOSAL_POINTS_PER_SIDE_MAX",
  "FORMER_PLAYER", "POD_VOTE_TIMEOUT_MS", "DISCORD_MESSAGE_MAX", "HOUSE_RULE_NAME_MAX", "HOUSE_RULE_TEXT_MAX",
];

// A fake Tonk Tonk: polls by message id, each with its Discord voters.
function setup({ failCreate = false, failRemind = false } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(DIR, "schema.sql"), "utf8"));
  db.prepare(`INSERT INTO players (id, name, playgroup_user_id, discord_user_id, active) VALUES
    (1, 'Ana', 101, '9001', 1), (2, 'Ben', 102, '9002', 1), (3, 'Cy', 103, '9003', 1),
    (4, 'Dee', 104, NULL, 1), (5, 'Old', 105, '9005', 0)`).run();
  db.prepare("UPDATE players SET is_admin = 1 WHERE id = 1").run();
  db.prepare(`INSERT INTO house_rules (id, name, text, position, locked) VALUES
    (1, 'Banned cards', 'Banned cards stay banned.', 1, 1), (2, 'Scooping', 'Scoop at sorcery speed.', 2, 0)`).run();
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
    remind: body => {
      if (failRemind) return [404, { error: "Not found" }];
      return [200, { ok: true, sent: body.discordIds, failed: [] }];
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
  const stages = RELAY.slice(RELAY.indexOf("const PROPOSAL_REMINDER_STAGES = ["), RELAY.indexOf("];", RELAY.indexOf("const PROPOSAL_REMINDER_STAGES = [")) + 2);
  vm.runInContext([...CONSTANTS.map(constant), stages.replace(/^const /, "var "), ...FUNCTIONS.map(source)].join("\n"), ctx);
  const env = { DB: d1(db), POD_VOTE_KEY: "k" };
  return { ctx, env, db, calls, polls };
}

async function propose(t, playerId = 1, extra = {}) {
  const body = { kind: "rule", ruleAction: "add", ruleName: "Sol Ring", title: "No more Sol Ring", out: ["Sol Ring is legal"], in: ["Sol Ring is banned"], ...extra };
  const res = await t.ctx.createProposal(t.env, { playerId }, body);
  assert.ok(res.ok, res.error);
  await t.ctx.postProposalToDiscord(t.env, res.announce);
  return res.announce;
}
// Objects made inside the vm context have its own Object prototype.
const plain = v => JSON.parse(JSON.stringify(v));
const row = (t, id) => t.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id);
// Moves a proposal's deadline into the past, as if its week ran out.
const expire = (t, id) => t.db.prepare("UPDATE proposals SET voting_closes_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
const votes = (t, id) => t.db.prepare("SELECT player_id, vote FROM proposal_votes WHERE proposal_id = ? ORDER BY player_id").all(id).map(r => [r.player_id, r.vote]);

test("a new proposal is posted as a poll in the vote channel and every active member is DMed", async () => {
  const t = setup();
  const id = await propose(t);
  const create = t.calls.find(c => c.route === "create");
  assert.equal(create.headers["X-Pod-Vote-Key"], "k");
  assert.equal(create.body.question, "No more Sol Ring");
  assert.match(create.body.content, /\*\*Out:\*\*\n• Sol Ring is legal\n\*\*In:\*\*\n• Sol Ring is banned/);
  assert.match(create.body.content, /New rule: \*\*Sol Ring\*\*/);
  assert.match(create.body.content, /can't end early/);
  assert.match(create.body.content, /more Yes than No passes it and a tie goes to a team battle/);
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
  assert.match(content, /Voting closes <t:\d+:F> \(<t:\d+:R>\)/);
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

test("a majority before the deadline doesn't end the vote early", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").yes = ["9001", "9002", "9003"];
  await t.ctx.runProposalPollSync(t.env);
  const p = row(t, id);
  assert.equal(p.status, "open");
  assert.equal(p.discord_closed_at, null);
  assert.equal(t.polls.get("700").closed, null);
  // ...and people can still change their vote in Discord.
  t.polls.get("700").yes = ["9001"];
  t.polls.get("700").no = ["9002", "9003"];
  await t.ctx.syncProposalPolls(t.env);
  assert.deepEqual(votes(t, id), [[1, "yes"], [2, "no"], [3, "no"]]);
});

test("at the deadline more Yes than No adopts it, adds the rule, and closes the poll with the result", async () => {
  const t = setup();
  const id = await propose(t);
  // Abstentions don't count: 2 yes, 1 no, 1 silent passes.
  t.polls.get("700").yes = ["9001", "9002"];
  t.polls.get("700").no = ["9003"];
  expire(t, id);
  await t.ctx.runProposalPollSync(t.env);

  const p = row(t, id);
  assert.equal(p.status, "adopted");
  assert.ok(p.discord_closed_at);
  assert.equal(t.polls.get("700").closed, "**No more Sol Ring**\n✅ **Passed** (2 yes · 1 no). **Sol Ring** is added to #pod_rules.");
  const rule = t.db.prepare("SELECT name, text, position, status, added_by_proposal_id FROM house_rules WHERE name = 'Sol Ring'").get();
  assert.deepEqual({ ...rule }, { name: "Sol Ring", text: "Sol Ring is banned", position: 3, status: "active", added_by_proposal_id: id });

  // Closing again is a no-op.
  t.calls.length = 0;
  assert.equal(await t.ctx.closeDecidedProposalPolls(t.env), 0);
  assert.ok(!t.calls.some(c => c.route === "close"));
});

test("a passed change edits the rule's text; a passed removal removes it; Banned cards can't be targeted", async () => {
  const t = setup();
  const locked = await t.ctx.createProposal(t.env, { playerId: 1 }, { kind: "rule", ruleAction: "remove", ruleTargetId: 1, title: "Unban stuff" });
  assert.match(locked.error, /Banned cards can't be voted on/);

  const change = await propose(t, 1, { ruleAction: "change", ruleTargetId: 2, ruleName: undefined, title: "Scoop any time", out: ["ignored"], in: ["Scoop at instant speed."] });
  // Out is the rule as it stands, whatever the form sent.
  assert.deepEqual(t.db.prepare("SELECT text FROM proposal_points WHERE proposal_id = ? AND side = 'out'").all(change).map(r => r.text), ["Scoop at sorcery speed."]);
  t.polls.get("700").yes = ["9001"];
  expire(t, change);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(t.db.prepare("SELECT text FROM house_rules WHERE id = 2").get().text, "Scoop at instant speed.");
  assert.match(t.polls.get("700").closed, /\*\*Scooping\*\* is updated in #pod_rules/);

  const remove = await propose(t, 1, { ruleAction: "remove", ruleTargetId: 2, ruleName: undefined, title: "No scooping rule", in: [] });
  t.polls.get("701").yes = ["9001", "9002"];
  expire(t, remove);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(t.db.prepare("SELECT status FROM house_rules WHERE id = 2").get().status, "removed");
  assert.match(t.polls.get("701").closed, /\*\*Scooping\*\* is removed from #pod_rules/);
});

test("a rule proposal must say what it does to the rules", async () => {
  const t = setup();
  const base = { kind: "rule", title: "T", out: ["a"], in: ["b"] };
  assert.match((await t.ctx.createProposal(t.env, { playerId: 1 }, base)).error, /adds a new rule, changes one, or removes one/);
  assert.match((await t.ctx.createProposal(t.env, { playerId: 1 }, { ...base, ruleAction: "add" })).error, /short name/);
  assert.match((await t.ctx.createProposal(t.env, { playerId: 1 }, { ...base, ruleAction: "add", ruleName: "scooping" })).error, /already a rule called/);
  assert.match((await t.ctx.createProposal(t.env, { playerId: 1 }, { ...base, ruleAction: "change", ruleTargetId: 99 })).error, /Pick the rule/);
});

test("more No than Yes at the deadline doesn't pass; nobody voting expires it", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").yes = ["9001"];
  t.polls.get("700").no = ["9002", "9003"];
  expire(t, id);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(row(t, id).shelved_reason, "majority_no");
  assert.match(t.polls.get("700").closed, /❌ \*\*Didn't pass\*\* \(1 yes · 2 no\)/);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM house_rules WHERE name = 'Sol Ring'").get().n, 0);

  const quiet = await propose(t, 1, { ruleName: "Quiet" });
  expire(t, quiet);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(row(t, quiet).shelved_reason, "expired");
  assert.match(t.polls.get("701").closed, /Nobody voted/);
});

test("a tie waits for the team battle, which the admin records", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").yes = ["9001"];
  t.polls.get("700").no = ["9002"];
  expire(t, id);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(row(t, id).status, "open");
  assert.match(t.polls.get("700").closed, /🤝 \*\*Tied\*\* \(1 yes · 1 no\)\. It's settled by a team battle/);
  const board = await t.ctx.computeProposalsData(t.env, { playerId: 1 });
  assert.equal(board.proposals.find(p => p.id === id).awaitingTeamBattle, true);
  // Voting has closed.
  assert.equal((await t.ctx.voteOnProposal(t.env, { playerId: 4 }, { proposalId: id, vote: "yes" })).status, 409);

  assert.equal((await t.ctx.settleProposalTeamBattle(t.env, { playerId: 2 }, { proposalId: id, winner: "yes" })).status, 403);
  assert.ok((await t.ctx.settleProposalTeamBattle(t.env, { playerId: 1 }, { proposalId: id, winner: "yes" })).ok);
  assert.equal(row(t, id).status, "adopted");
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM house_rules WHERE name = 'Sol Ring'").get().n, 1);
  await t.ctx.closeDecidedProposalPolls(t.env);
  assert.match(t.polls.get("700").closed, /⚔️ \*\*Yes won the team battle\*\*, so it passes\. \*\*Sol Ring\*\* is added/);
});

test("reopening a shelved proposal posts a fresh poll and DMs again", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").no = ["9001", "9002", "9003"];
  expire(t, id);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(row(t, id).shelved_reason, "majority_no");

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

// Sets a proposal's deadline this many minutes from now.
const closesIn = (t, id, minutes) => t.db.prepare(`UPDATE proposals SET voting_closes_at = datetime('now', '${minutes >= 0 ? "+" : ""}${minutes} minutes') WHERE id = ?`).run(id);
const reminders = t => t.calls.filter(c => c.route === "remind");

test("reminders go at 3 days, 1 day, 3 hours, 1 hour and 10 minutes, each once, only to members who haven't voted", async () => {
  const t = setup();
  const id = await propose(t);
  t.polls.get("700").yes = ["9001"];

  closesIn(t, id, 6 * 24 * 60);
  assert.deepEqual(plain(await t.ctx.runProposalReminders(t.env)), []);

  closesIn(t, id, 3 * 24 * 60 - 1);
  assert.deepEqual(plain(await t.ctx.runProposalReminders(t.env)), [{ proposalId: id, stage: "3d", sent: 2, failed: 0 }]);
  const r = reminders(t)[0].body;
  // Ana voted in Discord (re-read first); Dee has no Discord; Old is inactive.
  assert.deepEqual(r.discordIds, ["9002", "9003"]);
  assert.equal(r.left, "3 days");
  assert.equal(r.voteUrl, "https://discord.com/channels/1/1471954892682825849/700");
  assert.equal(r.inDiscord, true);

  // Same stage again: nothing.
  assert.deepEqual(plain(await t.ctx.runProposalReminders(t.env)), []);
  for (const [minutes, stage, left] of [[24 * 60 - 1, "1d", "1 day"], [179, "3h", "3 hours"], [59, "1h", "1 hour"], [9, "10m", "10 minutes"]]) {
    closesIn(t, id, minutes);
    assert.equal(plain(await t.ctx.runProposalReminders(t.env))[0].stage, stage);
    assert.equal(reminders(t).at(-1).body.left, left);
  }
  assert.equal(reminders(t).length, 5);

  // Closed: no more.
  closesIn(t, id, -1);
  assert.deepEqual(plain(await t.ctx.runProposalReminders(t.env)), []);
});

test("someone who votes in Discord right before a reminder doesn't get it", async () => {
  const t = setup();
  const id = await propose(t);
  closesIn(t, id, 59);
  t.polls.get("700").yes = ["9001", "9002"];
  t.polls.get("700").no = ["9003"];
  // Everyone linked has voted: the stage is recorded with nobody to DM.
  assert.deepEqual(plain(await t.ctx.runProposalReminders(t.env)), [{ proposalId: id, stage: "1h", sent: 0, failed: 0 }]);
  assert.equal(reminders(t).length, 0);
});

test("a missed stage is skipped, not sent late", async () => {
  const t = setup();
  const id = await propose(t);
  closesIn(t, id, 50);
  assert.equal(plain(await t.ctx.runProposalReminders(t.env))[0].stage, "1h");
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM proposal_reminders WHERE proposal_id = ?").get(id).n, 1);
});

test("a failed reminder isn't recorded, so the next minute retries it", async () => {
  const t = setup({ failRemind: true });
  const id = await propose(t);
  closesIn(t, id, 179);
  assert.deepEqual(plain(await t.ctx.runProposalReminders(t.env)), []);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM proposal_reminders").get().n, 0);
  assert.equal(reminders(t).length, 1);
});

test("an anonymous vote's reminders point at the app", async () => {
  const t = setup();
  const id = await propose(t, 1, { anonymous: true });
  closesIn(t, id, 9);
  await t.ctx.runProposalReminders(t.env);
  const r = reminders(t)[0].body;
  assert.equal(r.inDiscord, false);
  assert.equal(r.voteUrl, t.ctx.APP_URL);
  assert.deepEqual(r.discordIds, ["9001", "9002", "9003"]);
});

test("a rule's text can be a whole rule, not just a bullet; Out keeps the full current rule", async () => {
  const t = setup();
  const long = "Pod members can scoop during games at sorcery speed, during one of the players' main phases, " + "and only after announcing it to the table. ".repeat(4);
  t.db.prepare("UPDATE house_rules SET text = ? WHERE id = 2").run(long.trim());
  const id = await propose(t, 1, { ruleAction: "change", ruleTargetId: 2, ruleName: undefined, title: "Scoop wording", in: [long.trim() + " Even on turn one."] });
  const out = t.db.prepare("SELECT text FROM proposal_points WHERE proposal_id = ? AND side = 'out'").get(id).text;
  assert.equal(out, long.trim());
  assert.ok(out.length > 200);
  t.polls.get("700").yes = ["9001"];
  expire(t, id);
  await t.ctx.runProposalPollSync(t.env);
  assert.equal(t.db.prepare("SELECT text FROM house_rules WHERE id = 2").get().text, long.trim() + " Even on turn one.");
  // Pros and cons are still short bullets.
  const tooLong = await t.ctx.createProposal(t.env, { playerId: 1 }, { kind: "idea", title: "I", pro: ["x".repeat(201)] });
  assert.match(tooLong.error, /up to 200 characters/);
});

test("the admin can tidy a rule's name and wording without a vote", async () => {
  const t = setup();
  assert.equal((await t.ctx.editHouseRuleWording(t.env, { playerId: 2 }, { ruleId: 2, name: "Scoops", text: "x" })).status, 403);
  assert.match((await t.ctx.editHouseRuleWording(t.env, { playerId: 1 }, { ruleId: 2, name: "banned CARDS", text: "x" })).error, /already a rule called/);
  assert.match((await t.ctx.editHouseRuleWording(t.env, { playerId: 1 }, { ruleId: 2, name: "Scooping", text: "" })).error, /needs its text/);
  assert.equal((await t.ctx.editHouseRuleWording(t.env, { playerId: 1 }, { ruleId: 99, name: "A", text: "b" })).status, 404);
  assert.ok((await t.ctx.editHouseRuleWording(t.env, { playerId: 1 }, { ruleId: 2, name: "Scooping", text: "Pod members may scoop at sorcery speed." })).ok);
  assert.deepEqual({ ...t.db.prepare("SELECT name, text FROM house_rules WHERE id = 2").get() }, { name: "Scooping", text: "Pod members may scoop at sorcery speed." });
});
