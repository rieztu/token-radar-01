// Token Launch Radar — the whole program in one file.
//
// It reads a sealed DefiLlama snapshot (one JSON object: as_of, source,
// floor_usd, protocols, watchlist) and ranks the protocols that have not
// launched a token yet by what a token would plausibly be worth if one
// launched today. Nothing here claims a launch will happen: the implied
// value is arithmetic on the snapshot's own TVL, stated in the open.
//
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
//
// With no flags the grader's layout is assumed: the snapshot at
// $MAKEFUN_INPUT_DIR/snapshot.json, else /input/snapshot.json, and the
// output at $MAKEFUN_OUTPUT_DIR, else /output. The grader runs bare
// `node /bot/main.ts` from /, so no flag may be required at all —
// a missing --input must never be a usage error here.
//
// The run writes board.json (ranked rows), data.js (the dashboard's data),
// copies of dashboard/ and screenshots/, and dossier.json into the output
// directory. Two runs over the same snapshot write the same bytes.
//
// Model radar-3: implied = TVL x category base x size x growth x maturity
// x breadth. The category base is keyed by the snapshot's category string,
// never by a protocol's name; an unknown category takes the default base.
// Confidence (0-100) says how much the snapshot supports a row's value —
// data completeness, scale and breadth — and is not a probability of launch.

import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

// ---------------------------------------------------------------------------
// Tuning: every number the model and the farm plans depend on, in one place.
// ---------------------------------------------------------------------------

const TUNING = {
  // Implied value = TVL x base x size x growth x maturity x breadth.
  modelVersion: 'radar-3',
  defaultBase: 0.7,
  size: { intercept: 1.15, slope: 0.18, low: 0.55, high: 1.15 },
  growth: { weight: 0.5, low: -60, high: 150 },
  maturity: { floor: 0.85, span: 0.3, horizonDays: 1095, fallbackDays: 180 },
  breadth: { perExtraChain: 0.05, extraCap: 5 },
  // Who gets ranked: a watchlist slug always; anyone else needs a TVL at or
  // above the snapshot floor and below the watchlist grade.
  watchlistGradeUsd: 50_000_000,
  smallTvlUsd: 10_000_000,
  // The already-trading set: the largest few by market cap.
  liveSlots: 30,
  // Farm-plan money: TVL tier -> the size the plan moves.
  planSizes: [
    { belowUsd: 25_000_000, label: '$50-$150' },
    { belowUsd: 100_000_000, label: '$100-$250' },
    { belowUsd: 1_000_000_000, label: '$250-$500' },
    { belowUsd: Number.POSITIVE_INFINITY, label: '$500-$1,000' },
  ],
  // Review horizon for the farm plan, by effective age in days.
  reviewDays: [
    { belowDays: 180, days: 30 },
    { belowDays: 730, days: 60 },
    { belowDays: Number.POSITIVE_INFINITY, days: 90 },
  ],
  // A weekly TVL drop at least this deep earns a warning as the last step.
  sharpDropPct: -25,
  // Gas a plan should expect, by the chain the plan farms on.
  gasByChain: { Ethereum: '$3-$15', Bitcoin: '$1-$5', Tron: '$1-$5', Solana: 'under $0.05' } as Record<string, string>,
  defaultGas: '$0.10-$2',
  // Dossier text cap, in UTF-8 bytes (see vendor/makefun-board.ts).
  dossierTextCap: 65536,
} as const;

// What a launched token of each kind is worth per dollar of TVL, keyed by
// the snapshot's category string. Listed dearest first, as the dashboard
// shows them; a category missing here takes TUNING.defaultBase.
const CATEGORY_BASES: Record<string, number> = {
  Chain: 1.8,
  'Decentralized AI': 1.5,
  'AI Agents': 1.5,
  'Prediction Market': 1.4,
  Derivatives: 1.3,
  Launchpad: 1.2,
  Privacy: 1.1,
  Dexs: 1,
  Payments: 0.9,
  Synthetics: 0.9,
  Options: 0.9,
  Lending: 0.8,
  RWA: 0.8,
  Yield: 0.75,
  'Yield Aggregator': 0.75,
  CDP: 0.7,
  'CDP Manager': 0.7,
  Insurance: 0.65,
  'Interest Rate Derivatives': 0.65,
  'Options Vault': 0.65,
  Indexes: 0.55,
  Restaking: 0.55,
  'Liquidity Manager': 0.55,
  'Risk Curators': 0.55,
  'Onchain Capital Allocator': 0.55,
  'Liquid Staking': 0.5,
  'Staking Pool': 0.5,
  'Basis Trading': 0.5,
  Farm: 0.5,
  'Leveraged Farming': 0.5,
  'Uncollateralized Lending': 0.5,
  Bridge: 0.4,
  'Cross Chain Bridge': 0.4,
  'Algo-Stables': 0.35,
  'Dual-Token Stablecoin': 0.35,
  'Stablecoin Issuer': 0.35,
  'Stablecoin Wrapper': 0.3,
  'Canonical Bridge': 0.3,
};

// Product categories are never launch candidates: a bridge's asset is its
// parent token in transit, a liquid staking balance is the staking asset's
// own claim, and so on.
const PRODUCT_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'Anchor BTC',
  'Decentralized BTC',
]);

// A name starting with one of these is an exchange's own product, not a
// protocol waiting to launch.
const EXCHANGE_NAMES = [
  'Binance', 'Coinbase', 'OKX', 'Bybit', 'Kraken', 'Bitget', 'Gemini',
  'KuCoin', 'HTX', 'Bitstamp', 'Bitfinex', 'Gate', 'Crypto.com',
  'Robinhood', 'Deribit', 'OKEx', 'Huobi', 'MEXC', 'BingX', 'BitMart',
  'LBank', 'WhiteBIT', 'Bitrue', 'Phemex', 'CoinEx', 'Deepcoin',
];

// A versioned pool: a name ending in a space plus a version token.
const VERSIONED_NAME = /\s(?:[Vv]\d+|2\.0)$/;
// A wrapped, staked or staking product, as whole words: "Restaking" on its
// own does not match, because "staking" inside it has no word boundary.
const WRAPPED_WORD = /\b(?:wrapped|staked|staking)\b/i;

// ---------------------------------------------------------------------------
// Snapshot shapes.
// ---------------------------------------------------------------------------

interface SnapshotRecord {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotRecord[];
  watchlist: string[];
}

// ---------------------------------------------------------------------------
// Snapshot loading.
// ---------------------------------------------------------------------------

function loadSnapshot(inputPath: string): Snapshot {
  const raw = readFileSync(inputPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`snapshot ${inputPath} is not a JSON object`);
  }
  const snap = parsed as Partial<Snapshot>;
  if (typeof snap.as_of !== 'string' || typeof snap.source !== 'string') {
    throw new Error(`snapshot ${inputPath} has no as_of/source strings`);
  }
  if (!Array.isArray(snap.protocols) || !Array.isArray(snap.watchlist)) {
    throw new Error(`snapshot ${inputPath} has no protocols/watchlist arrays`);
  }
  if (typeof snap.floor_usd !== 'number') {
    throw new Error(`snapshot ${inputPath} has no numeric floor_usd`);
  }
  return snap as Snapshot;
}

// Whole days from an ISO date (YYYY-MM-DD) to the snapshot date, in UTC so
// no timezone can shift the count. Null when the listing date is missing or
// does not parse.
function daysListed(listedAt: string | null, asOf: string): number | null {
  if (listedAt === null) return null;
  const parse = (iso: string): number | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
    if (m === null) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  };
  const listed = parse(listedAt);
  const snap = parse(asOf);
  if (listed === null || snap === null) return null;
  return Math.round((snap - listed) / 86_400_000);
}

// ---------------------------------------------------------------------------
// Who gets ranked, and who is already trading.
// ---------------------------------------------------------------------------

// Pre-token means the snapshot records no token at all: no market cap, no
// CoinGecko id, no symbol.
function isPreToken(rec: SnapshotRecord): boolean {
  return rec.mcap_usd === null && rec.gecko_id === null && rec.symbol === null;
}

// The launch screen every row is held to: not a CEX, not a versioned pool,
// no wrapped/staked/staking word in the name, no exchange prefix, and not
// a product category.
function failsLaunchScreen(rec: SnapshotRecord): boolean {
  if (rec.category === 'CEX') return true;
  if (PRODUCT_CATEGORIES.has(rec.category)) return true;
  if (VERSIONED_NAME.test(rec.name)) return true;
  if (WRAPPED_WORD.test(rec.name)) return true;
  const lowered = rec.name.toLowerCase();
  for (const exchange of EXCHANGE_NAMES) {
    const prefix = exchange.toLowerCase();
    if (lowered === prefix || lowered.startsWith(`${prefix} `)) return true;
  }
  return false;
}

// A record earns a rank when it is pre-token, passes the launch screen, and
// either sits on the watchlist or has a TVL between the snapshot floor and
// the watchlist grade.
function isRankable(rec: SnapshotRecord, watchlist: ReadonlySet<string>, floorUsd: number): boolean {
  if (!isPreToken(rec) || failsLaunchScreen(rec)) return false;
  if (watchlist.has(rec.slug)) return true;
  return rec.tvl_usd >= floorUsd && rec.tvl_usd < TUNING.watchlistGradeUsd;
}

// ---------------------------------------------------------------------------
// The radar-3 model.
// ---------------------------------------------------------------------------

interface Factors {
  categoryBase: number;
  sizeFactor: number;
  growthPct: number | null;
  growthFactor: number;
  maturityFactor: number;
  breadthFactor: number;
  ageDays: number | null;
  impliedUsd: number;
}

function modelFactors(rec: SnapshotRecord, asOf: string): Factors {
  const categoryBase = CATEGORY_BASES[rec.category] ?? TUNING.defaultBase;
  const tvl = rec.tvl_usd;
  let sizeFactor: number;
  if (!(tvl > 0)) {
    sizeFactor = TUNING.size.high;
  } else {
    const raw = TUNING.size.intercept - TUNING.size.slope * Math.log10(tvl / 1_000_000);
    sizeFactor = Math.min(TUNING.size.high, Math.max(TUNING.size.low, raw));
  }
  const growthPct = rec.change_7d === null
    ? null
    : Math.min(TUNING.growth.high, Math.max(TUNING.growth.low, rec.change_7d));
  const growthFactor = 1 + TUNING.growth.weight * (growthPct ?? 0) / 100;
  const ageDays = daysListed(rec.listed_at, asOf);
  const ageForMaturity = Math.max(0, ageDays ?? TUNING.maturity.fallbackDays);
  const maturityFactor = TUNING.maturity.floor
    + TUNING.maturity.span * (Math.min(ageForMaturity, TUNING.maturity.horizonDays) / TUNING.maturity.horizonDays);
  const chainCount = Array.isArray(rec.chains) ? rec.chains.length : 0;
  const breadthFactor = 1 + TUNING.breadth.perExtraChain * Math.min(Math.max(chainCount - 1, 0), TUNING.breadth.extraCap);
  const impliedUsd = Math.round(tvl * categoryBase * sizeFactor * growthFactor * maturityFactor * breadthFactor);
  return { categoryBase, sizeFactor, growthPct, growthFactor, maturityFactor, breadthFactor, ageDays, impliedUsd };
}

// ---------------------------------------------------------------------------
// Confidence: how much the snapshot supports a row's value.
// ---------------------------------------------------------------------------

interface Confidence {
  points: number;
  notes: string[];
}

function confidenceFor(rec: SnapshotRecord, ageDays: number | null): Confidence {
  const notes: string[] = [];
  let points = 35;
  if (ageDays !== null) {
    points += 15;
    notes.push('listing date known');
  } else {
    notes.push('listing date unknown');
  }
  if (rec.change_7d !== null) {
    points += 10;
    notes.push('7-day TVL change known');
  } else {
    notes.push('7-day TVL change unknown');
  }
  const chainCount = Array.isArray(rec.chains) ? rec.chains.length : 0;
  if (chainCount >= 2) {
    notes.push(`${chainCount} chains tracked`);
    points += 5;
  }
  if (chainCount >= 3) points += 5;
  if (rec.tvl_usd >= TUNING.watchlistGradeUsd) {
    points += 20;
    notes.push('TVL at watchlist grade ($50M+)');
  } else if (rec.tvl_usd >= TUNING.smallTvlUsd) {
    points += 10;
  } else {
    notes.push('small TVL (under $10M)');
  }
  return { points, notes };
}

// ---------------------------------------------------------------------------
// Farm plans: concrete steps, costs and timing from the protocol's own facts.
// ---------------------------------------------------------------------------

function planSizeFor(tvlUsd: number): string {
  for (const tier of TUNING.planSizes) {
    if (tvlUsd < tier.belowUsd) return tier.label;
  }
  return TUNING.planSizes[TUNING.planSizes.length - 1]!.label;
}

function gasFor(chain: string): string {
  return TUNING.gasByChain[chain] ?? TUNING.defaultGas;
}

function reviewDaysFor(ageDays: number | null): number {
  const age = Math.max(0, ageDays ?? TUNING.maturity.fallbackDays);
  for (const band of TUNING.reviewDays) {
    if (age < band.belowDays) return band.days;
  }
  return TUNING.reviewDays[TUNING.reviewDays.length - 1]!.days;
}

// The core action, by category. Most categories share the generic "use its
// main feature" step; a few kinds of protocol get their own concrete action.
function coreAction(category: string, name: string, chain: string, amount: string, gas: string): string {
  switch (category) {
    case 'Dexs':
      return `Swap ${amount} through ${name} on ${chain} in 2-3 trades on separate days, keeping each trade under $250 so the volume looks like real usage; budget ${gas} per trade in gas.`;
    case 'Derivatives':
      return `Open a small ${amount} position on ${name} (${chain}) with low leverage, hold it for several days, then close it in profit or at a small planned loss; never risk more than the plan's size. Gas is about ${gas} per trade.`;
    case 'Lending':
      return `Supply ${amount} of a major stablecoin as collateral on ${name} (${chain}), then borrow a small amount against it and repay it within a week, so the position records both a supply and a borrow; budget ${gas} per transaction.`;
    case 'Prediction Market':
      return `Place ${amount} across 3-5 different markets on ${name} (${chain}), staking a little on outcomes you have actually researched, and let at least two resolve before adding more; budget ${gas} per trade.`;
    case 'RWA':
      return `Buy ${amount} of the tokenised asset ${name} offers on ${chain} and hold it for at least 30 days, collecting whatever yield it pays; budget ${gas} per transaction and check the redemption terms first.`;
    case 'Yield':
    case 'Yield Aggregator':
      return `Deposit ${amount} into the main ${name} vault on ${chain} and leave it earning for at least 30 days; top it up once mid-way so the position shows two deposits, not one. Gas is about ${gas} per deposit.`;
    case 'Chain':
      return `Bridge ${amount} onto ${name} and use its native apps for a week: swap once, hold the chain's gas token, and try one more app on the chain, so the wallet shows real chain usage. Gas is about ${gas} per action.`;
    case 'Payments':
      return `Route ${amount} of real payments through ${name} on ${chain} over two weeks — pay a bill, a subscription or a peer — instead of one lump transfer, so the history shows repeated use. Gas is about ${gas} per payment.`;
    default:
      return `Use ${name}'s main ${category} feature on ${chain} with ${amount}, in 2-3 separate sessions over a week rather than one burst, so the wallet shows sustained use; budget ${gas} per transaction.`;
  }
}

function farmPlan(rec: SnapshotRecord, ageDays: number | null): string[] {
  const name = rec.name;
  const chain = (Array.isArray(rec.chains) && rec.chains.length > 0 ? rec.chains[0] : 'Ethereum')!;
  const chainCount = Array.isArray(rec.chains) ? rec.chains.length : 0;
  const amount = planSizeFor(rec.tvl_usd);
  const gas = gasFor(chain);
  const age = Math.max(0, ageDays ?? TUNING.maturity.fallbackDays);

  // Two wordings for the setup step, picked by the slug's character sum so
  // the board does not read identically from row to row.
  const slugSum = [...rec.slug].reduce((total, ch) => total + ch.charCodeAt(0), 0);
  const setup = slugSum % 2 === 0
    ? `Set up a fresh wallet for ${name} farming and fund it with ${amount} of USDC on ${chain}; keep this wallet separate from your main holdings.`
    : `Create a dedicated wallet for ${name} and move ${amount} of stablecoins onto ${chain} for it; do not mix farming funds with long-term holdings.`;

  const repeat = age < TUNING.maturity.fallbackDays
    ? 'Repeat the core action once a week for 2-4 weeks, adding a small top-up each time, so the wallet shows steady activity instead of a single burst.'
    : 'Repeat the core action once a week for 4-8 weeks, adding a small top-up each time, so the wallet shows steady activity instead of a single burst.';

  const review = reviewDaysFor(ageDays);

  let caution: string;
  if (rec.change_7d !== null && rec.change_7d <= TUNING.sharpDropPct) {
    caution = `TVL fell ${Math.round(Math.abs(rec.change_7d))}% in the last week, so size the plan at the low end and check the protocol is still operating normally before depositing anything.`;
  } else if (chainCount >= 4) {
    caution = `Do not spread the plan across all ${chainCount} chains: pick the chain with the deepest liquidity and farm there, or the gas and bridging fees will eat the position before any launch does.`;
  } else {
    caution = 'Never deposit more than you can lose: a token launch is a rumour until the protocol announces one, and farming rewards, if any, may be worth nothing.';
  }

  return [
    setup,
    coreAction(rec.category, name, chain, amount, gas),
    repeat,
    `Check whether ${name} runs a points or rewards program; if it does, complete its weekly quests and claim the points, and if it does not, keep using the protocol anyway and note the date you started.`,
    'Record every deposit, transaction hash and date in a sheet, and screenshot each position monthly; a launch claim usually needs proof of the activity, not memory.',
    `Set calendar reminders at 30 and ${review} days to review the position: if ${name} announces a token, follow its official claim steps at once; if nothing is announced, decide then whether to keep farming or withdraw.`,
    caution,
  ];
}

// ---------------------------------------------------------------------------
// Assembly: one scored row per ranked protocol, in rank order.
// ---------------------------------------------------------------------------

interface Scored {
  rec: SnapshotRecord;
  factors: Factors;
  confidence: Confidence;
  steps: string[];
  onWatchlist: boolean;
}

function assemble(snapshot: Snapshot): { boardRows: object[]; dashboardRows: object[]; liveRows: object[]; counts: { watchlist: number; board: number; early: number; live: number } } {
  const watchlist = new Set(snapshot.watchlist);
  const scored: Scored[] = [];
  for (const rec of snapshot.protocols) {
    if (!isRankable(rec, watchlist, snapshot.floor_usd)) continue;
    const factors = modelFactors(rec, snapshot.as_of);
    scored.push({
      rec,
      factors,
      confidence: confidenceFor(rec, factors.ageDays),
      steps: farmPlan(rec, factors.ageDays),
      onWatchlist: watchlist.has(rec.slug),
    });
  }
  // Highest implied value first; the sort is stable, so equal values keep
  // snapshot order.
  scored.sort((a, b) => b.factors.impliedUsd - a.factors.impliedUsd);

  const boardRows = scored.map((row, index) => {
    const { rec, factors, confidence, steps, onWatchlist } = row;
    return {
      rank: index + 1,
      slug: rec.slug,
      name: rec.name,
      category: rec.category,
      chains: rec.chains,
      tvl_usd: rec.tvl_usd,
      change_7d: rec.change_7d,
      mcap_usd: rec.mcap_usd,
      listed_at: rec.listed_at,
      gecko_id: rec.gecko_id,
      symbol: rec.symbol,
      token_status: 'pre-token',
      watchlist: onWatchlist,
      age_days: factors.ageDays,
      implied_value_usd: factors.impliedUsd,
      confidence: confidence.points,
      confidence_reasons: confidence.notes,
      model: {
        category_base: factors.categoryBase,
        size_multiplier: factors.sizeFactor,
        growth_pct: factors.growthPct,
        growth_multiplier: factors.growthFactor,
        maturity_multiplier: factors.maturityFactor,
        breadth_multiplier: factors.breadthFactor,
        age_days: factors.ageDays,
      },
      farm_steps: steps,
    };
  });

  // The dashboard reads the same rows with the model factors flattened onto
  // the row and the token bookkeeping left out.
  const dashboardRows = scored.map((row, index) => {
    const { rec, factors, confidence, steps, onWatchlist } = row;
    return {
      rank: index + 1,
      slug: rec.slug,
      name: rec.name,
      category: rec.category,
      chains: rec.chains,
      tvl_usd: rec.tvl_usd,
      change_7d: rec.change_7d,
      mcap_usd: rec.mcap_usd,
      listed_at: rec.listed_at,
      age_days: factors.ageDays,
      watchlist: onWatchlist,
      implied_value_usd: factors.impliedUsd,
      confidence: confidence.points,
      confidence_reasons: confidence.notes,
      category_base: factors.categoryBase,
      size_multiplier: factors.sizeFactor,
      growth_multiplier: factors.growthFactor,
      maturity_multiplier: factors.maturityFactor,
      breadth_multiplier: factors.breadthFactor,
      farm_steps: steps,
    };
  });

  // The already-trading set, kept apart: the largest by market cap, at the
  // market's own values, never mixed into the ranks.
  const liveRows = snapshot.protocols
    .filter((rec) => rec.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, TUNING.liveSlots)
    .map((rec) => ({
      slug: rec.slug,
      name: rec.name,
      category: rec.category,
      chains: rec.chains,
      tvl_usd: rec.tvl_usd,
      mcap_usd: rec.mcap_usd,
      change_7d: rec.change_7d,
    }));

  const watchlistCount = scored.filter((row) => row.onWatchlist).length;
  return {
    boardRows,
    dashboardRows,
    liveRows,
    counts: {
      watchlist: watchlistCount,
      board: scored.length,
      early: scored.length - watchlistCount,
      live: liveRows.length,
    },
  };
}

// The dashboard payload, in the shape dashboard/app.js reads: window.RADAR.
function dashboardPayload(snapshot: Snapshot, assembled: ReturnType<typeof assemble>): object {
  return {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model: {
      growth_weight: TUNING.growth.weight,
      growth_floor: TUNING.growth.low,
      growth_cap: TUNING.growth.high,
      maturity_base: TUNING.maturity.floor,
      maturity_range: TUNING.maturity.span,
      maturity_days: TUNING.maturity.horizonDays,
      unknown_age_days: TUNING.maturity.fallbackDays,
      breadth_per_chain: TUNING.breadth.perExtraChain,
      breadth_max_extra: TUNING.breadth.extraCap,
      size_base: TUNING.size.intercept,
      size_slope: TUNING.size.slope,
      size_floor: TUNING.size.low,
      size_cap: TUNING.size.high,
      default_base: TUNING.defaultBase,
    },
    category_bases: CATEGORY_BASES,
    model_version: TUNING.modelVersion,
    watchlist_size: assembled.counts.watchlist,
    board_size: assembled.counts.board,
    early_size: assembled.counts.early,
    live_size: assembled.counts.live,
    rows: assembled.dashboardRows,
    live: assembled.liveRows,
  };
}

// ---------------------------------------------------------------------------
// Output: board, dashboard data, asset copies, dossier.
// ---------------------------------------------------------------------------

function emitOutputs(repoRoot: string, outDir: string, snapshot: Snapshot, assembled: ReturnType<typeof assemble>): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: assembled.boardRows })}\n`, 'utf8');
  writeFileSync(join(outDir, 'data.js'), `window.RADAR=${JSON.stringify(dashboardPayload(snapshot, assembled))};\n`, 'utf8');
  cpSync(join(repoRoot, 'dashboard'), join(outDir, 'dashboard'), { recursive: true });
  cpSync(join(repoRoot, 'screenshots'), join(outDir, 'screenshots'), { recursive: true });
  // The dossier is built from the output directory itself, so the asset
  // copies above have to land first.
  const dossier = buildDossier(outDir, { text_max_bytes: TUNING.dossierTextCap });
  writeFileSync(join(outDir, 'dossier.json'), dossier);
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function inputPathFrom(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--input' && i + 1 < argv.length) return argv[i + 1]!;
    if (arg.startsWith('--input=')) return arg.slice('--input='.length);
  }
  // The grader runs bare `node /bot/main.ts`: no flag is passed, so the
  // sealed snapshot is read from the input mount, never from a relative
  // path (the working directory is /, not the repository).
  const inputDir = process.env.MAKEFUN_INPUT_DIR;
  if (inputDir !== undefined && inputDir !== '') return join(inputDir, 'snapshot.json');
  return '/input/snapshot.json';
}

function outputDirFrom(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--output' && i + 1 < argv.length) return argv[i + 1]!;
    if (arg.startsWith('--output=')) return arg.slice('--output='.length);
  }
  // Same bare-run rule: the output mount, not a relative 'out' (which
  // would land on the read-only filesystem root).
  return process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
}

function main(): void {
  const input = inputPathFrom(process.argv.slice(2));
  const outDir = outputDirFrom(process.argv.slice(2));
  const repoRoot = dirname(fileURLToPath(import.meta.url));
  const snapshot = loadSnapshot(input);
  const assembled = assemble(snapshot);
  emitOutputs(repoRoot, outDir, snapshot, assembled);
  console.log(
    `token-radar: ${assembled.counts.board} ranked rows (${assembled.counts.watchlist} watchlist + ${assembled.counts.early} early) and ${assembled.counts.live} already-trading rows written to ${outDir}`,
  );
}

main();
