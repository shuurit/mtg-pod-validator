// computeRosterDiff (app.js): which playgroup.gg decks and members are
// offered as new. Pulled out of app.js by source.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const APP = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
const start = APP.indexOf("function computeRosterDiff(");
const SOURCE = APP.slice(start, APP.indexOf("\n}\n", start) + 2);

function diff(players) {
  const ctx = {
    players, rosterUpdateOptimisticallyTrackedUsernames: new Set(),
    normalizeCommanderName: n => n.toLowerCase(),
  };
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx);
  const deck = (id, name) => ({ id, commander_name: name, archived: false });
  return JSON.parse(JSON.stringify(ctx.computeRosterDiff({
    members: [
      { user_id: 1, username: "ana_pg", tracked: true, mapped_player: "Ana" },
      { user_id: 2, username: "ben_pg", tracked: true, mapped_player: "Ben" },
      { user_id: 3, username: "newbie", tracked: false, mapped_player: null },
    ],
    decks_by_username: {
      ana_pg: [deck(10, "Atraxa"), deck(11, "Krenko")],
      ben_pg: [deck(20, "Edgar"), deck(21, "Yuriko")],
      newbie: [deck(30, "Omnath")],
    },
  })));
}
const ana = { name: "Ana", decks: [{ name: "Atraxa", playgroupId: "10" }] };
const ben = { name: "Ben", decks: [{ name: "Edgar", playgroupId: "20" }] };
const summary = d => d.newDecksForExisting.map(g => [g.player, g.decks.map(x => x.commander_name)]);

test("a switched-off player's decks are never offered as new", () => {
  const d = diff([ana]);
  assert.deepEqual(summary(d), [["Ana", ["Krenko"]]]);
  assert.deepEqual(d.newPlayers.map(p => p.username), ["newbie"]);
});

test("switched back on, only the decks the app doesn't have are offered", () => {
  assert.deepEqual(summary(diff([ana, ben])), [["Ana", ["Krenko"]], ["Ben", ["Yuriko"]]]);
});

test("an active player with no decks yet gets all of theirs offered", () => {
  assert.deepEqual(summary(diff([ana, { name: "Ben", decks: [] }])), [["Ana", ["Krenko"]], ["Ben", ["Edgar", "Yuriko"]]]);
});
