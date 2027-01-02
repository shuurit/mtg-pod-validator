"""
Posts the decks the bracket check found an infinite two-card combo in to
Discord: one card per active player, each combo linked to its Commander
Spellbook page. Read live from the relay's GET /players (bracketCheck).

Run by hand from the "Post Bracket Report" workflow. It's a plain new
message: not tracked in discord_last_post.json, so the next game's report
doesn't delete it.

    python scripts/post_bracket_report.py --dry-run     # print, don't post
    python scripts/post_bracket_report.py

Needs RELAY_INTERNAL_KEY, and DISCORD_WEBHOOK_URL unless --dry-run.
"""
import json
import os
import sys
import time

import requests

from discord_common import DISCORD_HEADERS

PLAYERS_URL = "https://mtg-pod-validator-relay.mattdomi18.workers.dev/players"
COMBO_URL = "https://commanderspellbook.com/combo/"
COLOR = 0xE0A526
# Discord's limits are 4096 for one embed's description and 6000 characters
# and 10 embeds for one message.
EMBED_MAX = 4000
MESSAGE_MAX = 5500

INTRO = (
    "## Bracket 4: infinite combos\n"
    "Each deck below has a two-card infinite combo in its Archidekt list, so the app counts it as bracket 4. "
    "Tap a combo to see how it works.\n"
    "Changed your list? Open the deck in the Vault and tap **Check again**."
)

# Commander Spellbook calls these infinite or near-infinite, but they happen
# once and don't loop (read by hand, Jan 2027).
NOT_LOOPS = {
    "113-7428",   # Celestial Mantle + Defiling Daemogoth
    "3373-4141",  # Astarion, the Decadent + Blood Tribute
    "4141-4475",  # Wound Reflection + Blood Tribute
    "3011-4174",  # Heartless Hidetsugu + Fiendish Duo
}


def combo_lines(deck):
    lines = []
    for combo in (deck.get("bracketCheck") or {}).get("combos") or []:
        url = combo.get("url") or ""
        if not url.startswith(COMBO_URL) or url[len(COMBO_URL):].strip("/") in NOT_LOOPS:
            continue
        cards = " + ".join(name.split(" // ")[0] for name in combo["cards"])
        lines.append(f"- [{cards}]({url})")
    return lines


def build_embeds(players):
    embeds = []
    for player in players:
        if not player.get("active", True):
            continue
        blocks = []
        for deck in sorted(player["decks"], key=lambda d: d["name"]):
            lines = [] if deck.get("archived") else combo_lines(deck)
            if lines:
                blocks.append("\n".join([f"**{deck['name'].split(' // ')[0]}**", *lines]))
        if not blocks:
            continue
        title = f"{player['name']}: {len(blocks)} deck{'' if len(blocks) == 1 else 's'}"
        parts = [blocks[0]]
        for block in blocks[1:]:
            if len(parts[-1]) + len(block) + 1 > EMBED_MAX:
                parts.append(block)
            else:
                parts[-1] += "\n" + block
        for i, part in enumerate(parts):
            embeds.append({"title": title if i == 0 else f"{player['name']} (continued)", "description": part, "color": COLOR})
    return embeds


def build_messages(players):
    messages = []
    size = 0
    for embed in build_embeds(players):
        length = len(embed["title"]) + len(embed["description"])
        if not messages or size + length > MESSAGE_MAX or len(messages[-1]["embeds"]) == 10:
            messages.append({"embeds": [], "allowed_mentions": {"parse": []}})
            size = 0
        messages[-1]["embeds"].append(embed)
        size += length
    if messages:
        messages[0]["content"] = INTRO
    return messages


def main():
    resp = requests.get(PLAYERS_URL, headers={"X-Internal-Key": os.environ.get("RELAY_INTERNAL_KEY", "")}, timeout=30)
    resp.raise_for_status()
    messages = build_messages(resp.json()["players"])
    if not messages:
        print("No deck has an infinite combo -- nothing to post.")
        return
    if "--dry-run" in sys.argv[1:]:
        print(json.dumps(messages, indent=2, ensure_ascii=False))
        return
    for message in messages:
        sent = requests.post(f"{os.environ['DISCORD_WEBHOOK_URL']}?wait=true", json=message, headers=DISCORD_HEADERS, timeout=15)
        # Not raise_for_status: its message would print the webhook URL.
        if not sent.ok:
            sys.exit(f"Discord answered HTTP {sent.status_code}: {sent.text[:300]}")
        time.sleep(0.5)
    print(f"Posted {len(messages)} message(s).")


if __name__ == "__main__":
    main()
