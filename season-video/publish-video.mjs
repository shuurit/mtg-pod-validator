// Copies out/season-N.mp4 and .jpg into the app's videos/ folder and lists
// them in videos/seasons.json, which the Closing Ceremony reads. The ?v= is
// the file's own hash, so a remade video isn't served from a phone's cache.
//
//   node publish-video.mjs 4
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const n = Number(process.argv[2]);
if (!Number.isInteger(n) || n <= 0) throw new Error("Give a season id");
const here = path.dirname(fileURLToPath(import.meta.url));
const videos = path.join(here, "..", "videos");
const publish = (file) => {
  const from = path.join(here, "out", file);
  copyFileSync(from, path.join(videos, file));
  return `videos/${file}?v=${createHash("sha1").update(readFileSync(from)).digest("hex").slice(0, 8)}`;
};
const listPath = path.join(videos, "seasons.json");
const list = JSON.parse(readFileSync(listPath, "utf8"));
list[n] = { src: publish(`season-${n}.mp4`), poster: publish(`season-${n}.jpg`) };
writeFileSync(listPath, JSON.stringify(list, null, 2) + "\n");
