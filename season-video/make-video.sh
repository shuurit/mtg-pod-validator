#!/usr/bin/env bash
# Renders, scores and compresses the season build-season.mjs last loaded, and
# checks the result: out/season-N.mp4 and its poster out/season-N.jpg.
#   bash make-video.sh 4
set -euo pipefail
cd "$(dirname "$0")"
n="$1"
grep -q "\"id\": $n," season-data.js || { echo "season-data.js isn't season $n; run build-season.mjs $n first"; exit 1; }
mkdir -p out

# The score is quick; a third of the machine is left for it and the encoder.
"${PYTHON:-python3}" music.py out/music.wav
ffmpeg -v error -y -i out/music.wav -af loudnorm=I=-16:TP=-1.5 out/music-master.wav
npx hyperframes render -q high -w 3 -o out/season-silent.mp4 > out/render.log 2>&1 || { tail -c 3000 out/render.log; exit 1; }

# ~10 MB at 1080p; +faststart lets it start playing before it fully downloads.
ffmpeg -v error -y -i out/season-silent.mp4 -i out/music-master.wav -map 0:v -map 1:a \
  -c:v libx264 -preset slow -crf 26 -tune animation -pix_fmt yuv420p \
  -c:a aac -b:a 128k -movflags +faststart -shortest "out/season-$n.mp4"
# Poster: the intro title card, not the podium, so it doesn't spoil the winner.
ffmpeg -v error -y -ss 4.5 -i "out/season-$n.mp4" -frames:v 1 -vf scale=1280:-2 -q:v 4 "out/season-$n.jpg"

# A cut-short or silent video must fail here rather than be published.
want=$(sed -n 's/.*id="root".* data-duration="\([0-9.]*\)".*/\1/p' index.html)
got=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "out/season-$n.mp4")
streams=$(ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "out/season-$n.mp4" | sort | tr '\n' ' ')
awk -v w="$want" -v g="$got" 'BEGIN { d = w - g; exit !(w > 0 && d < 0.5 && d > -0.5) }' || { echo "Expected ${want}s, got ${got}s"; exit 1; }
[ "$streams" = "audio video " ] || { echo "Expected audio and video, got: $streams"; exit 1; }
echo "out/season-$n.mp4: ${got}s"
