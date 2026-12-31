# Season closing-ceremony video

A Hyperframes (via Kinocut) composition that turns a closed season's trophies,
decks and games into a ~110s MTG-themed recap video.

## It runs by itself

When a season's trophies lock in (normally the moment it's closed), the relay
starts `.github/workflows/season-video.yml`, which builds the video from the
locked-in results, checks it, and publishes it to `videos/`. Until it's there
the Closing Ceremony opens on the step-by-step trophies instead. If it fails,
or a video needs remaking, run it by hand: Actions tab → Season Video → Run
workflow, with the season's id. Turn "publish" off to only get a download.

It needs nothing beyond what the Discord report already uses: the Worker's
`GITHUB_TOKEN` and the `RELAY_INTERNAL_KEY` repo secret.

## Making one locally

```bash
npm install
node build-season.mjs 4                 # needs `npx wrangler login`; no id = most recently closed
npx hyperframes snapshot --at 4,40,95   # spot-check frames
bash make-video.sh 4                    # out/season-4.mp4 and .jpg (needs ffmpeg, numpy, scipy)
node publish-video.mjs 4                # copy into ../videos and list it in seasons.json
```

`build-season.mjs` runs read-only SELECTs against the live D1 database through
wrangler (or, with `RELAY_INTERNAL_KEY` set, asks the relay's
`GET /season-video-data`), downloads commander art into `assets/art/`, and
copies each awarded trophy's emblem from the repo's `emblems/` folder into
`assets/emblems/`. The queries and trophy names come from `SEASON_VIDEO_SQL`
and `ACHIEVEMENTS` in `cloudflare-worker/relay.js`. The video's length follows
the number of trophies, so it also sets `data-duration` in `index.html`.

Scenes: intro → The Battlefield (season totals) → The Command Zone (every
commander played) → Battle Log (every game + wins) → one turn-phase per trophy
category (Upkeep → Cleanup) → The Hoard (trophy counts) → Final Judgment
(podium) → next-season outro.

The soundtrack is `music.py`: an original procedural lo-fi fantasy loop
(72 BPM, D minor; plucked lute arpeggios, pad, bass, soft beat, ocarina
melody) with harp glissandos into each scene and a bell on every emblem
reveal. Its scene timings mirror `index.html` (and the total
in `build-season.mjs`), so change them together.

## Where the app finds it

The Closing Ceremony plays the video for any season listed in
`videos/seasons.json`, keyed by the season's id. The files are served by GitHub
Pages next to `emblems/`. Each link carries a hash of its file, so a remade
video replaces the old one on phones that already played it.
