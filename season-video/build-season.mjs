// Pulls one season's trophies, decks and games out of the live D1 database
// (read-only SELECTs via wrangler) and writes season-data.js for index.html.
// Commander art is downloaded into assets/art/ because Hyperframes renders
// must not fetch from the network.
//
//   node build-season.mjs            -> most recently closed season
//   node build-season.mjs 3          -> a specific season id
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.join(here, "..", "cloudflare-worker");

// The SQL and the trophy names both live in relay.js; read them from there.
const relay = readFileSync(path.join(workerDir, "relay.js"), "utf8");

// With RELAY_INTERNAL_KEY set (the season-video GitHub workflow) the data
// comes from the relay's GET /season-video-data; otherwise it's queried with
// wrangler, which needs `npx wrangler login`.
async function loadFromRelay(sid) {
  const res = await fetch(`https://mtg-pod-validator-relay.mattdomi18.workers.dev/season-video-data?season=${sid}`, {
    headers: { "X-Internal-Key": process.env.RELAY_INTERNAL_KEY },
  });
  if (!res.ok) throw new Error(`relay answered ${res.status}: ${await res.text()}`);
  return res.json();
}

// On Windows `npx` needs a shell, so the SQL is collapsed onto one line and
// double-quoted as a single argument (the queries only use single quotes).
function q(sql) {
  const oneLine = sql.replace(/\s+/g, " ").trim();
  const out = execFileSync(`npx wrangler d1 execute mtg-pod-validator-db --remote --json --command "${oneLine}"`, {
    cwd: workerDir, encoding: "utf8", shell: true, stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out)[0].results;
}
function loadWithWrangler(arg) {
  const sid = arg || q("SELECT id FROM seasons WHERE closed_at IS NOT NULL ORDER BY id DESC LIMIT 1")[0]?.id;
  const literal = relay.match(/^const SEASON_VIDEO_SQL = (\{[\s\S]*?^\});/m)[1];
  const sql = new Function(`return ${literal}`)();
  const run = (key) => q(sql[key].replace("?", Number(sid)));
  return { season: run("season")[0], awards: run("awards"), decks: run("decks"), games: run("games"), players: run("players") };
}

const arg = Number(process.argv[2]) || null;
if (process.env.RELAY_INTERNAL_KEY && !arg) throw new Error("Give a season id");
const { season, awards: rawAwards, decks, games, players } = process.env.RELAY_INTERNAL_KEY ? await loadFromRelay(arg) : loadWithWrangler(arg);
if (!season) throw new Error("No such season");
const sid = season.id;

// Trophy names/descriptions live in relay.js's ACHIEVEMENTS array, not in D1.
const block = relay.slice(relay.indexOf("const ACHIEVEMENTS = ["));
const defs = {};
for (const m of block.matchAll(/id: "([^"]+)",\s*category: "([^"]+)",\s*title: "([^"]+)",[\s\S]*?description: "([^"]+)"/g)) {
  defs[m[1]] = { category: m[2], title: m[3], description: m[4] };
}

// Trophies retired since that season have no name any more; leave them out.
const awardRows = rawAwards.filter((a) => defs[a.id]).map((a) => ({ ...a, ...defs[a.id] }));

// A tied trophy is shared: season_awards has a row per winner, the video one
// trophy naming all of them (`winner`), each counted in the Hoard (`winners`).
const awards = [];
for (const { winner, display, ...a } of awardRows) {
  let t = awards.find((x) => x.id === a.id);
  if (!t) awards.push((t = { ...a, winners: [], displays: [] }));
  t.winners.push(winner);
  if (!t.displays.includes(display)) t.displays.push(display);
}
for (const t of awards) {
  t.winners.sort();
  t.winner = t.winners.length < 2 ? t.winners[0] : t.winners.slice(0, -1).join(", ") + " & " + t.winners.at(-1);
  t.display = t.displays.join(" / ");
  delete t.displays;
}

// Decks whose commander never synced from playgroup.gg have no art or colors
// in D1, which left a blank tile. Look those up on Scryfall by deck name;
// partner decks are named "A/B", so use A's art and both cards' colors.
const scryfallHeaders = { "User-Agent": "mtg-pod-validator-season-video/1.0", Accept: "application/json" };
async function scryfallCard(name) {
  const res = await fetch("https://api.scryfall.com/cards/named?exact=" + encodeURIComponent(name), { headers: scryfallHeaders });
  await new Promise((r) => setTimeout(r, 100));
  return res.ok ? res.json() : null;
}
const lookedUp = {};
for (const d of [...decks, ...games].filter((d) => !d.art)) {
  if (!(d.deck in lookedUp)) {
    const name = d.deck.replace(/\s*\([^)]*\)$/, ""); // "Eshki, Temur's Roar (Manny's)"
    const whole = await scryfallCard(name);
    const cards = whole ? [whole] : (await Promise.all(name.split("/").map((n) => n.trim()).filter(Boolean).map(scryfallCard))).filter(Boolean);
    const art = cards.map((c) => (c.image_uris ?? c.card_faces?.[0]?.image_uris)?.art_crop).find(Boolean) ?? null;
    if (!art) console.warn("no art found for", d.deck);
    lookedUp[d.deck] = { art, ci: [..."WUBRG"].filter((k) => cards.some((c) => c.color_identity.includes(k))).join("") };
  }
  d.art = lookedUp[d.deck].art;
  d.ci ||= lookedUp[d.deck].ci;
}

// Download each distinct art URL once.
const artDir = path.join(here, "assets", "art");
mkdirSync(artDir, { recursive: true });
const localArt = {};
for (const url of new Set([...decks, ...games].map((d) => d.art).filter(Boolean))) {
  const file = createHash("sha1").update(url).digest("hex").slice(0, 12) + ".jpg";
  const dest = path.join(artDir, file);
  if (!existsSync(dest)) {
    // Scryfall answers 400 without a User-Agent and Accept header.
    const res = await fetch(url, { headers: { "User-Agent": "mtg-pod-validator-season-video/1.0", Accept: "image/*" } });
    await new Promise((r) => setTimeout(r, 100)); // Scryfall asks for ~10 req/s max
    if (!res.ok) { console.warn("art failed", url); continue; }
    writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  }
  localArt[url] = "assets/art/" + file;
}
for (const d of [...decks, ...games]) d.art = localArt[d.art] || null;

// Trophy emblems are the app's own art (emblems/<achievement id>.png at the
// repo root); copy the ones this season awarded next to the composition.
const emblemDir = path.join(here, "assets", "emblems");
mkdirSync(emblemDir, { recursive: true });
for (const a of awards) {
  const src = path.join(here, "..", "emblems", a.id + ".png");
  if (existsSync(src)) { copyFileSync(src, path.join(emblemDir, a.id + ".png")); a.emblem = "assets/emblems/" + a.id + ".png"; }
  else console.warn("no emblem for", a.id);
}

// A player's "signature" deck is the one they piloted most this season;
// it becomes the art on each trophy card they won.
const signature = {};
for (const d of decks) if (d.art && !signature[d.player]) signature[d.player] = { deck: d.deck, art: d.art, ci: d.ci };

const data = {
  season: { id: sid, label: season.label, first: games[0]?.date, last: games.at(-1)?.date },
  awards, decks, games, players, signature,
};
writeFileSync(path.join(here, "season-data.js"), "window.SEASON = " + JSON.stringify(data, null, 1) + ";\n");

// The video's length follows the number of trophies (same sums as index.html
// and music.py), and the renderer reads it from the static attribute.
const PODIUM = ["season-champion", "second-place", "third-place"];
const perPhase = Object.values(Object.groupBy(awards.filter((a) => !PODIUM.includes(a.id)), (a) => a.category));
const seconds = 37.5 + perPhase.reduce((t, list) => t + 3.6 + list.length, 0) + 7 + 16 + 6.5;
const htmlPath = path.join(here, "index.html");
const html = readFileSync(htmlPath, "utf8");
const sized = html.replace(/(<div id="root"[^>]* data-duration=")[^"]*"/, `$1${Number(seconds.toFixed(3))}"`);
if (sized !== html) writeFileSync(htmlPath, sized);
console.log(`${season.label}: ${awards.length} trophies, ${decks.length} decks, ${games.length} games, ${Object.keys(localArt).length} art files`);
