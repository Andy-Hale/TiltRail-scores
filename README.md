# TiltRail-scores

The public leaderboard of [TiltRail](https://github.com/Andy-Hale/TiltRail), and the small relay that writes it.

**Leaderboard:** https://andy-hale.github.io/TiltRail-scores/

## How it works

```
TiltRail  --best scores-->  relay (Cloudflare Worker)  --commit-->  docs/scores.json
TiltRail and the web page  <--read--  docs/scores.json
```

- A TiltRail sends scores only after its owner turns on **Settings > Online > Score Sync** and picks a 3-letter tag.
- The relay checks each request and writes `docs/scores.json`. It holds the only GitHub token, and that token can write to this repository only. No TiltRail holds a token.
- Each board keeps the best 20 scores, one for each device. Devices with different rails (G2 and E2, or the bench board) have separate boards.

## What is stored

For each entry: the 3-letter tag, the score, the kind of device (G2, E2, BENCH), its firmware version, the time, and `dev`. `dev` is 12 hex digits made from the device's public key; it lets a device replace its own entry and nobody else's.

Nothing else is stored. The relay keeps no IP addresses and writes no log.

## What is in this repository

| Path | What |
|---|---|
| `docs/scores.json` | the leaderboard data. The relay writes it. One entry on each line |
| `docs/index.html` | the leaderboard web page (GitHub Pages) |
| `relay/src/index.js` | the relay |
| `relay/test/` | the relay's tests: `cd relay && npm test` (needs Node 20 or newer, nothing to install) |
| `relay/wrangler.jsonc` | the relay's Cloudflare settings |

## What the relay checks

- The request's shape and size, and each score against the game's limits.
- The signature. Each TiltRail makes its own key pair and signs what it sends.
- Only a better score replaces a device's entry.
- Limits: 10 seconds between changes from one device, and 100 new devices each day.
- A list of blocked devices.

It can not check that a score was really played. Someone with a TiltRail and the source code can send a made-up score from their own device.

## Removing a score

Edit `docs/scores.json` on GitHub:

1. Delete the entry's line. Keep the commas right: every entry of a board ends with a comma, except the last one.
2. To also block that device, add its `dev` to `"banned"`, for example `"banned":["0123456789ab"],`.

The relay tidies the file the next time it writes.

## Turning score upload off

Cloudflare dashboard → Workers & Pages → `tiltrail-scores` → Domains → turn off the `workers.dev` address. Uploads stop. The leaderboard, the games and firmware updates keep working.

## Credits and license

Built by Andrew Hale, with AI assistance (Claude, by Anthropic). MIT license, see `LICENSE`.
