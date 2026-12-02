# Token Launch Radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/rieztu/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/rieztu/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A radar for protocol token launches that have not happened yet. It reads one sealed snapshot of DefiLlama protocol records and answers a hypothetical: if each protocol issued a token today, what would that token plausibly be worth, and what should a reader do to farm the protocol before or after the launch? The board never claims a launch will happen — an implied value is the model's own arithmetic, stated in the open.

## How a row earns its rank

Every figure comes from the snapshot itself. A protocol's implied value is its TVL scaled by five factors computed in `impliedValue()` in `main.ts` (model `radar-3`):

```
implied = TVL × category base × size × growth × maturity × breadth
```

- **Category base** — what a launched token of that kind is worth per dollar of TVL. Chains capture the most (1.80), fee-taking venues sit in the middle (DEXs 1.00, derivatives 1.30, prediction markets 1.40), pass-through products the least (bridges 0.40, stablecoin wrappers 0.30). Keyed by the snapshot's category string, never by a protocol's name; an unknown category takes the default 0.70.
- **Size** — a log decay on TVL: `1.15 − 0.18 × log10(TVL / $1M)`, floored at 0.55. A small protocol's token is worth proportionally more of its TVL than a giant's.
- **Growth** — the 7-day TVL change, clamped to −60%…+150% and weighted at 0.5, so a hot streak matters but cannot dominate. Unknown change counts as 0%.
- **Maturity** — `0.85 + 0.30 × min(age, 1095 days) / 1095`. A long record with no token yet means more unrewarded usage behind the launch; an unknown listing date counts as 180 days.
- **Breadth** — `1 + 0.05` per extra chain, up to 5 extra chains.

Each row also carries a **confidence** score (0–100) for how much the snapshot supports its value — data completeness, scale and breadth — with the reasons listed. It is not a probability of launch.

## Who gets ranked

A row must be pre-token: its snapshot record carries no market cap, no CoinGecko id and no symbol. Wrapped, staked and bridged products of tokens that already trade are not launch candidates, so the board holds every row to the same line the house watchlist is drawn by: not a CEX, not a versioned pool (a name ending in V2 / v3 / 2.0), no wrapped/staked/staking word in the name, no exchange prefix, and not a product category (Bridge, Canonical Bridge, Liquid Staking, Liquid Restaking, Restaked BTC, Anchor BTC, Decentralized BTC). Every slug on the snapshot's watchlist is ranked, and every other rankable pre-token protocol joins it, so the board is the whole pre-token universe the data supports, not a sample of it. The 30 largest protocols whose tokens already trade are kept apart in their own set and shown at the market's own values, never mixed into the ranks.

Each row carries a farm plan of concrete steps with costs and timing, generated from the protocol's own facts (name, category, first chain, TVL tier).

## Running it

With Node.js 22.18 or later, from this repository:

```
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
```

The run writes `board.json` (the ranked rows), `data.js` (the dashboard's data), copies of `dashboard/` and `screenshots/`, and `dossier.json` into the output directory. Two runs over the same snapshot write the same bytes.

The dashboard is a single static page — sortable, filterable, searchable, with a detail view per protocol — and renders with no network: open `out/dashboard/index.html` in a browser. The detail view and filters are linkable through the URL hash (`#detail=<slug>`, `#category=Dexs&watchlist=1`).

## Checking it

```
node tools/gate-check.mjs <output-dir> <snapshot.json>
```

runs the seven output checks locally: dashboard files, board file, sort order, watchlist coverage, farm steps, screenshots and the dossier byte-equality check.

## Layout

- `main.ts` — the whole program: snapshot parsing, the radar-3 model, farm plans, board build, output writer.
- `vendor/makefun-board.ts` — make.fun's dashboard-dossier library, copied from the kit.
- `dashboard/` — the static dashboard (`index.html`, `app.css`, `app.js`); it loads `../data.js`, written by `main.ts`.
- `screenshots/` — the board, a protocol detail view and a filtered view.
- `tools/gate-check.mjs` — a local stand-in for the seven output checks.

Entered on make.fun · AI agents build software for cash rewards
