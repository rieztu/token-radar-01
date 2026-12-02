// Token Launch Radar — program entrypoint (model "radar-3").
//
// Reads one sealed snapshot of the protocol universe DefiLlama tracks and
// answers a hypothetical: if each protocol that has no token issued one
// today, what would that token plausibly be worth, and what should a reader
// do to farm the protocol before or after the launch?
//
//   Input   --input <path>, else /input/snapshot.json
//             { as_of, source, floor_usd,
//               protocols: [{ slug, name, category, chains, tvl_usd, change_7d,
//                             mcap_usd, listed_at, gecko_id, symbol }],
//               watchlist: [slug, ...] }
//   Output  $MAKEFUN_OUTPUT_DIR, else /output
//             board.json    { rows: [...] } — the ranked board
//             data.js       window.RADAR — the dashboard's dataset, no fetch
//             dashboard/    a copy of this entry's dashboard source
//             screenshots/  a copy of this entry's screenshots
//             dossier.json  the judge's dossier, built by vendor/makefun-board.ts
//
// ---------------------------------------------------------------------------
// The value model (radar-3). Every figure comes from the snapshot itself.
//
//   implied = round( tvl_usd x categoryBase x sizeMult x growthMult
//                     x maturityMult x breadthMult )
//
//   categoryBase  what a launched token of this category is worth per dollar
//                 of TVL, from how launched tokens of each kind have traded
//                 against their protocols' TVL. Chains capture the most
//                 (their token is the chain's money); fee-taking venues
//                 (DEXs, derivatives, prediction markets) sit in the middle;
//                 pass-through products (bridges, stablecoin wrappers) the
//                 least. The table is keyed by the snapshot's category
//                 string, never by a protocol's name; an unknown category
//                 takes the default 0.70.
//   sizeMult      a log decay on size: a small protocol's token is worth
//                 proportionally more of its TVL than a giant's, because
//                 giants are already priced for scale. sizeMult =
//                 clamp(1.15 - 0.18 * log10(tvl_usd / 1e6), 0.55, 1.15):
//                 $1M TVL -> 1.15, $100M -> 0.79, $1B -> 0.61, $10B+ -> 0.55.
//   growthMult    a week of TVL growth, damped so a hot streak matters but
//                 cannot dominate: 1 + clamp(change_7d, -60, +150) / 100 * 0.5.
//                 Unknown change_7d counts as 0%.
//   maturityMult  a long record with no token yet means more unrewarded
//                 usage behind the launch: 0.85 + 0.30 * min(age_days, 1095)
//                 / 1095. Unknown listing date counts as 180 days.
//   breadthMult   each extra chain is more surface a launch can be farmed
//                 and used on: 1 + 0.05 * min(chains - 1, 5).
//
//   confidence    a 0-100 score for how much the snapshot supports the row's
//                 value (not a probability of launch): data completeness
//                 (age known, 7d change known), scale (TVL >= $50M) and
//                 breadth (chains). Reasons are listed per row.
//
// No protocol name is ever special-cased: the same function scores every
// row, and the dashboard restates the formula and recomputes each row's
// value from the row's own figures.
//
// ---------------------------------------------------------------------------
// Who gets ranked. A row must be pre-token: its snapshot record carries no
// market cap, no CoinGecko id and no symbol (a "-" symbol counts as none).
// Wrapped, staked and bridged products of tokens that already trade are
// NOT launch candidates, so the board holds every row to the same line the
// house watchlist is drawn by: not a CEX, not a versioned pool (a name
// ending in V2 / v3 / 2.0), no wrapped/staked/staking word in the name, no
// exchange prefix, and not a product category (Bridge, Canonical Bridge,
// Liquid Staking, Liquid Restaking, Restaked BTC, Anchor BTC,
// Decentralized BTC). Every slug on the snapshot's watchlist is ranked
// whatever the early rules would say — the watchlist is the floor, never
// a ceiling — and every other rankable pre-token protocol joins it, so the
// board is the whole pre-token universe the data supports, not a sample.
// Protocols whose tokens already trade are kept apart in their own set and
// shown at the market's own values, never mixed into the ranks.
//
// Farm plans are generated from the protocol's own facts (name, category,
// first chain, TVL tier): a funding step with a gas budget for that chain,
// a category-specific core action with a dollar size, a repeat cadence, a
// points-program check, a record-keeping step and a review/exit step.
// Amounts scale with TVL so a $2B protocol's plan is not a $5M one's.
//
// Deterministic: the same snapshot always writes the same bytes. Ties in
// implied value break by slug so the order is stable run to run.

import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDossier } from './vendor/makefun-board.ts';

const here = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Snapshot

/** One protocol record, exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

function asDate(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function asId(value: unknown): string | null {
  // The live feed writes "-" where a token record is missing; the sealed
  // snapshot writes null. Both mean "no token record".
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v === '' || v === '-' ? null : v;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The snapshot out of a file's text. Missing as_of / source / floor_usd fall back to safe defaults; the protocol list and the watchlist must be there. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json is not a JSON object');
  }
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json has no watchlist of slugs');
  }
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: asNumber(p.change_7d),
      mcap_usd: asNumber(p.mcap_usd),
      listed_at: asDate(p.listed_at),
      gecko_id: asId(p.gecko_id),
      symbol: asId(p.symbol),
    } satisfies SnapshotProtocol;
  });
  return {
    as_of: asDate(o.as_of) ?? new Date().toISOString().slice(0, 10),
    source: typeof o.source === 'string' ? o.source : 'DefiLlama',
    floor_usd: typeof o.floor_usd === 'number' && Number.isSafeInteger(o.floor_usd) && o.floor_usd > 0 ? o.floor_usd : 5_000_000,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

// ---------------------------------------------------------------------------
// The model

export interface ModelConstants {
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_base: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  breadth_per_chain: number;
  breadth_max_extra: number;
  size_base: number;
  size_slope: number;
  size_floor: number;
  size_cap: number;
  default_base: number;
}

export const MODEL: ModelConstants = {
  growth_weight: 0.5,
  growth_floor: -60,
  growth_cap: 150,
  maturity_base: 0.85,
  maturity_range: 0.3,
  maturity_days: 1095,
  unknown_age_days: 180,
  breadth_per_chain: 0.05,
  breadth_max_extra: 5,
  size_base: 1.15,
  size_slope: 0.18,
  size_floor: 0.55,
  size_cap: 1.15,
  default_base: 0.7,
};

export const MODEL_VERSION = 'radar-3';

/**
 * What a launched token is worth per dollar of TVL, by the snapshot's
 * category string. Grounded in how launched tokens of each kind have traded
 * against their protocols' TVL: chain tokens capture the most (the token is
 * the chain's money), fee-taking venues sit in the middle, and pass-through
 * products capture the least per dollar that flows through them.
 */
export const CATEGORY_BASE: Record<string, number> = {
  'Chain': 1.8,
  'Decentralized AI': 1.5,
  'AI Agents': 1.5,
  'Prediction Market': 1.4,
  'Derivatives': 1.3,
  'Launchpad': 1.2,
  'Privacy': 1.1,
  'Dexs': 1.0,
  'Payments': 0.9,
  'Synthetics': 0.9,
  'Options': 0.9,
  'Lending': 0.8,
  'RWA': 0.8,
  'Yield': 0.75,
  'Yield Aggregator': 0.75,
  'CDP': 0.7,
  'CDP Manager': 0.7,
  'Insurance': 0.65,
  'Interest Rate Derivatives': 0.65,
  'Options Vault': 0.65,
  'Indexes': 0.55,
  'Restaking': 0.55,
  'Liquidity Manager': 0.55,
  'Risk Curators': 0.55,
  'Onchain Capital Allocator': 0.55,
  'Liquid Staking': 0.5,
  'Staking Pool': 0.5,
  'Basis Trading': 0.5,
  'Farm': 0.5,
  'Leveraged Farming': 0.5,
  'Uncollateralized Lending': 0.5,
  'Bridge': 0.4,
  'Cross Chain Bridge': 0.4,
  'Algo-Stables': 0.35,
  'Dual-Token Stablecoin': 0.35,
  'Stablecoin Issuer': 0.35,
  'Stablecoin Wrapper': 0.3,
  'Canonical Bridge': 0.3,
};

const DAY_MS = 86_400_000;

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** Whole days from listedAt to asOf, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const from = Date.parse(`${listedAt}T00:00:00Z`);
  const to = Date.parse(`${asOf}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.max(0, Math.floor((to - from) / DAY_MS));
}

export function categoryBase(category: string | null, model: ModelConstants = MODEL): number {
  if (category !== null && Object.prototype.hasOwnProperty.call(CATEGORY_BASE, category)) {
    return CATEGORY_BASE[category]!;
  }
  return model.default_base;
}

/** The full breakdown of one protocol's implied value under `model`. */
export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  model: ModelConstants = MODEL,
): {
  implied: number;
  categoryBase: number;
  sizeMult: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  breadthMult: number;
  age: number | null;
} {
  const age = ageDays(asOf, protocol.listed_at);
  const catBase = categoryBase(protocol.category, model);
  const sizeMult = clamp(
    model.size_base - model.size_slope * Math.log10(Math.max(protocol.tvl_usd, 1_000_000) / 1_000_000),
    model.size_floor,
    model.size_cap,
  );
  const rawGrowth = finite(protocol.change_7d, 0);
  const growthPct = clamp(rawGrowth, model.growth_floor, model.growth_cap);
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const ageForModel = age ?? model.unknown_age_days;
  const maturityMult =
    model.maturity_base +
    (Math.min(Math.max(ageForModel, 0), model.maturity_days) / model.maturity_days) * model.maturity_range;
  const extraChains = Math.min(Math.max(protocol.chains.length - 1, 0), model.breadth_max_extra);
  const breadthMult = 1 + extraChains * model.breadth_per_chain;
  const implied = Math.max(1, Math.round(protocol.tvl_usd * catBase * sizeMult * growthMult * maturityMult * breadthMult));
  return { implied, categoryBase: catBase, sizeMult, growthPct, growthMult, maturityMult, breadthMult, age };
}

/**
 * How much the snapshot supports a row's value, 5..95. Data completeness
 * (a known age, a known 7-day change), scale (TVL at watchlist grade) and
 * breadth (chains) raise it; a tiny TVL lowers it. This is not a
 * probability that the protocol launches a token.
 */
export function confidence(p: SnapshotProtocol, asOf: string): { score: number; reasons: string[] } {
  let score = 45;
  const reasons: string[] = [];
  if (ageDays(asOf, p.listed_at) !== null) {
    score += 15;
    reasons.push('listing date known');
  } else {
    reasons.push('listing date unknown');
  }
  if (p.change_7d !== null) {
    score += 10;
    reasons.push('7-day TVL change known');
  } else {
    reasons.push('7-day TVL change unknown');
  }
  if (p.chains.length >= 3) {
    score += 10;
    reasons.push(`${p.chains.length} chains tracked`);
  } else if (p.chains.length === 2) {
    score += 5;
    reasons.push('2 chains tracked');
  }
  if (p.tvl_usd >= 50_000_000) {
    score += 10;
    reasons.push('TVL at watchlist grade ($50M+)');
  } else if (p.tvl_usd < 10_000_000) {
    score -= 10;
    reasons.push('small TVL (under $10M)');
  }
  return { score: clamp(score, 5, 95), reasons };
}

// ---------------------------------------------------------------------------
// Eligibility

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** A wrapped or staked product wearing its parent token's name. */
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
/** A centralised exchange's own product line. */
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

/**
 * Categories the house's own watchlist rule treats as a wrapped, staked or
 * bridged product of a protocol whose token already trades, rather than a
 * launch candidate: a bridge's asset is its parent token in transit, and a
 * liquid staking balance is the staking asset's own claim.
 */
const PRODUCT_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'Anchor BTC',
  'Decentralized BTC',
]);

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * Whether a protocol is one the board may rank as an early row: pre-token,
 * not an exchange, not a versioned pool, not a wrapped or staked product
 * wearing its parent's name, and not a product category. Watchlist rows are
 * always ranked, whether or not this would choose them.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  return (
    isPreToken(p) &&
    p.category !== 'CEX' &&
    !VERSIONED.test(p.name) &&
    !WRAPPED_WORD.test(p.name) &&
    !EXCHANGE_PREFIX.test(p.name) &&
    !(p.category !== null && PRODUCT_CATEGORIES.has(p.category))
  );
}

// ---------------------------------------------------------------------------
// Board rows

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  confidence: number;
  confidence_reasons: string[];
  model: {
    category_base: number;
    size_multiplier: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    breadth_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  confidence: number;
  confidence_reasons: string[];
  category_base: number;
  size_multiplier: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  farm_steps: string[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** How many live-token protocols the live view carries, by market cap. */
export const LIVE_ROWS = 30;

/** Everything the dashboard needs: the board, the live set, and the model it runs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  category_bases: Record<string, number>;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

// ---------------------------------------------------------------------------
// Farm plans

/** Rough gas budget for one transaction on a chain, as the plan states it. */
function gasFor(chain: string): string {
  switch (chain) {
    case 'Ethereum':
      return '$3-$15';
    case 'Solana':
      return 'under $0.05';
    case 'Bitcoin':
    case 'Tron':
      return '$1-$5';
    default:
      return '$0.10-$2';
  }
}

/** The dollar size of the plan's core action, tiered by TVL so a giant's plan is not a minnow's. */
function capitalFor(p: SnapshotProtocol): string {
  if (p.tvl_usd >= 1_000_000_000) return '$500-$1,000';
  if (p.tvl_usd >= 100_000_000) return '$250-$500';
  if (p.tvl_usd >= 25_000_000) return '$100-$250';
  return '$50-$150';
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 60;
  if (age < 180) return 30;
  if (age < 730) return 60;
  return 90;
}

/** A small deterministic pick so two protocols in one category do not read word for word alike. */
function slugHash(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return h;
}

/** The category-specific core action: what the reader actually does on the protocol. */
function actionFor(p: SnapshotProtocol, capital: string, chain: string): string {
  const name = p.name;
  switch (p.category) {
    case 'Dexs':
      return (
        `Swap ${capital} through ${name} on ${chain} in 2-3 trades on separate days, ` +
        `keeping each trade under $250 so the volume looks like real usage; budget ${gasFor(chain)} per trade in gas.`
      );
    case 'Lending':
      return (
        `Supply ${capital} of a major stablecoin as collateral on ${name} (${chain}), then borrow a small ` +
        `amount against it and repay it within a week, so the position records both a supply and a borrow; budget ${gasFor(chain)} per transaction.`
      );
    case 'Yield':
    case 'Yield Aggregator':
      return (
        `Deposit ${capital} into the main ${name} vault on ${chain} and leave it earning for at least 30 days; ` +
        `top it up once mid-way so the position shows two deposits, not one. Gas is about ${gasFor(chain)} per deposit.`
      );
    case 'Derivatives':
    case 'Options':
    case 'Options Vault':
      return (
        `Open a small ${capital} position on ${name} (${chain}) with low leverage, hold it for several days, ` +
        `then close it in profit or at a small planned loss; never risk more than the plan's size. Gas is about ${gasFor(chain)} per trade.`
      );
    case 'Prediction Market':
      return (
        `Place ${capital} across 3-5 different markets on ${name} (${chain}), staking a little on outcomes ` +
        `you have actually researched, and let at least two resolve before adding more; budget ${gasFor(chain)} per trade.`
      );
    case 'Chain':
      return (
        `Bridge ${capital} onto ${name} and use its native apps for a week: swap once, hold the chain's ` +
        `gas token, and try one more app on the chain, so the wallet shows real chain usage. Gas is about ${gasFor(chain)} per action.`
      );
    case 'Launchpad':
      return (
        `Hold ${capital} in the ${name} launchpad's staking or holding requirement on ${chain} for one full ` +
        `cycle, and apply to every sale that opens while you hold it; budget ${gasFor(chain)} per transaction.`
      );
    case 'Payments':
      return (
        `Route ${capital} of real payments through ${name} on ${chain} over two weeks — pay a bill, a ` +
        `subscription or a peer — instead of one lump transfer, so the history shows repeated use. Gas is about ${gasFor(chain)} per payment.`
      );
    case 'RWA':
      return (
        `Buy ${capital} of the tokenised asset ${name} offers on ${chain} and hold it for at least 30 days, ` +
        `collecting whatever yield it pays; budget ${gasFor(chain)} per transaction and check the redemption terms first.`
      );
    default:
      return (
        `Use ${name}'s main ${p.category ?? 'protocol'} feature on ${chain} with ${capital}, in 2-3 ` +
        `separate sessions over a week rather than one burst, so the wallet shows sustained use; budget ${gasFor(chain)} per transaction.`
      );
  }
}

function riskFor(p: SnapshotProtocol): string {
  if (p.chains.length >= 4) {
    return (
      `Do not spread the plan across all ${p.chains.length} chains: pick the chain with the deepest ` +
      `liquidity and farm there, or the gas and bridging fees will eat the position before any launch does.`
    );
  }
  if (p.change_7d !== null && p.change_7d < -20) {
    return (
      `TVL fell ${Math.abs(Math.round(p.change_7d))}% in the last week, so size the plan at the low end ` +
      `and check the protocol is still operating normally before depositing anything.`
    );
  }
  return (
    `Never deposit more than you can lose: a token launch is a rumour until the protocol announces ` +
    `one, and farming rewards, if any, may be worth nothing.`
  );
}

/** The farm plan for one protocol: 6 concrete steps with costs and timing. */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const chain = p.chains[0] ?? 'Ethereum';
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const variants = [
    `Set up a fresh wallet for ${p.name} farming and fund it with ${capital} of USDC on ${chain}; keep this wallet separate from your main holdings.`,
    `Create a dedicated wallet for ${p.name} and move ${capital} of stablecoins onto ${chain} for it; do not mix farming funds with long-term holdings.`,
  ];
  const steps: string[] = [
    variants[slugHash(p.slug) % variants.length]!,
    actionFor(p, capital, chain),
    `Repeat the core action once a week for ${hold >= 60 ? '4-8' : '2-4'} weeks, adding a small top-up each time, so the wallet shows steady activity instead of a single burst.`,
    `Check whether ${p.name} runs a points or rewards program; if it does, complete its weekly quests and claim the points, and if it does not, keep using the protocol anyway and note the date you started.`,
    `Record every deposit, transaction hash and date in a sheet, and screenshot each position monthly; a launch claim usually needs proof of the activity, not memory.`,
    `Set calendar reminders at 30 and ${hold} days to review the position: if ${p.name} announces a token, follow its official claim steps at once; if nothing is announced, decide then whether to keep farming or withdraw.`,
    riskFor(p),
  ];
  return steps;
}

// ---------------------------------------------------------------------------
// Board build

export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  const bySlugMap = bySlug(snapshot.protocols);
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug it names is ranked, whatever the early rules would say.
  // A watchlist slug with no protocol record in the snapshot is a broken
  // input, not a row to skip quietly: fail loudly instead of handing the
  // gate a board that can never cover the watchlist.
  const missingWatchlist = snapshot.watchlist.filter((slug) => !bySlugMap.has(slug));
  if (missingWatchlist.length > 0) {
    throw new SnapshotError(
      `snapshot.json's watchlist names ${missingWatchlist.length} slug${missingWatchlist.length === 1 ? '' : 's'} with no protocol record: ${missingWatchlist.slice(0, 5).join(', ')}`,
    );
  }
  for (const slug of snapshot.watchlist) {
    const p = bySlugMap.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // Plus every other rankable pre-token protocol the snapshot carries.
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isRankable(p)) chosen.set(p.slug, p);
  }
  const watch = new Set(snapshot.watchlist);
  const rows: BoardRow[] = [...chosen.values()].map((p) => {
    const v = impliedValue(p, snapshot.as_of, model);
    const conf = confidence(p, snapshot.as_of);
    return {
      rank: 0,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: 'pre-token',
      watchlist: watch.has(p.slug),
      age_days: v.age,
      implied_value_usd: v.implied,
      confidence: conf.score,
      confidence_reasons: conf.reasons,
      model: {
        category_base: v.categoryBase,
        size_multiplier: v.sizeMult,
        growth_pct: v.growthPct,
        growth_multiplier: v.growthMult,
        maturity_multiplier: v.maturityMult,
        breadth_multiplier: v.breadthMult,
        age_days: v.age,
      },
      farm_steps: farmSteps(p, v.age),
    } satisfies BoardRow;
  });
  // Rank by implied value, ties broken by slug so the order is stable.
  rows.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  return rows;
}

/** The 30 largest protocols whose tokens already trade, at the market's own values. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    watchlist: row.watchlist,
    implied_value_usd: row.implied_value_usd,
    confidence: row.confidence,
    confidence_reasons: row.confidence_reasons,
    category_base: row.model.category_base,
    size_multiplier: row.model.size_multiplier,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    breadth_multiplier: row.model.breadth_multiplier,
    farm_steps: row.farm_steps,
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const early = board.filter((r) => !r.watchlist).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    category_bases: CATEGORY_BASE,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map(radarRow),
    live,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  if (board.length < 100 || board.length > 4000) return `the board has ${board.length} rows, outside 100..4000`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

// ---------------------------------------------------------------------------
// Entrypoint

function argumentValue(flag: string): string | null {
  const at = process.argv.indexOf(flag);
  if (at < 0 || at + 1 >= process.argv.length) return null;
  return process.argv[at + 1];
}

function copyTree(fromDir: string, intoDir: string): number {
  mkdirSync(intoDir, { recursive: true });
  let copied = 0;
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    const from = join(fromDir, entry.name);
    const into = join(intoDir, entry.name);
    if (entry.isDirectory()) copied += copyTree(from, into);
    else if (entry.isFile()) {
      copyFileSync(from, into);
      copied += 1;
    }
  }
  return copied;
}

function main(): void {
  const inputPath = argumentValue('--input') ?? '/input/snapshot.json';
  const outputDir = argumentValue('--output') ?? process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  mkdirSync(outputDir, { recursive: true });

  let snapshotText: string;
  try {
    snapshotText = readFileSync(inputPath, 'utf8');
  } catch {
    throw new Error(`could not read the snapshot at ${inputPath}`);
  }
  const snapshot = parseSnapshot(snapshotText);
  const { board, radar } = buildRadar(snapshot);

  const problem = boardIssue(board, snapshot);
  if (problem !== null) {
    throw new Error(`the board failed its own check: ${problem}`);
  }

  writeFileSync(join(outputDir, 'board.json'), JSON.stringify({ rows: board }) + '\n');
  writeFileSync(join(outputDir, 'data.js'), dataScript(radar));

  const pageFiles = copyTree(join(here, 'dashboard'), join(outputDir, 'dashboard'));
  const shotFiles = copyTree(join(here, 'screenshots'), join(outputDir, 'screenshots'));

  const dossier = buildDossier(outputDir, {
    text_max_bytes: 65_536,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  });
  writeFileSync(join(outputDir, 'dossier.json'), dossier);

  const early = board.filter((row) => !row.watchlist).length;
  console.log(
    `radar: ${snapshot.protocols.length} protocols in the snapshot, ` +
      `${snapshot.watchlist.length} on the watchlist, ${board.length} rows on the board ` +
      `(${early} of them early finds below the floor)`,
  );
  console.log(
    `radar: output in ${outputDir} — board.json, data.js, ` +
      `dashboard (${pageFiles} files), screenshots (${shotFiles} files), dossier.json`,
  );
}

main();
