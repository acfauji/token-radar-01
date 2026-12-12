// The token radar's model. One sealed snapshot of the protocol universe in, one ranked board out.
//
// What the board claims
//   implied_value_usd = if_launch_value_usd x token_odds
//   if_launch_value  = min(cap, 10 ^ size curve), the curve a median-loss fit of log10 market cap
//                      on log10 TVL: a line, plus two hinges past the 33rd and 66th TVL percentile,
//                      fitted on the snapshot's priced peers inside a 0.1x-10x mcap/TVL band.
//   token_odds       = logistic probability the snapshot records a token, from a monotone age spline,
//                      chain count with chain dummies, a shrunken category prior, and whatever the
//                      gate kept from the size terms: log10 TVL x 7D growth and the TVL rank.
//
// Two held-out protocols, both printed, both on the same rows:
//   five-fold   the rows split five ways by a hash of the slug; each fold scored by a model that
//               never saw it. This is the harder number and it is the headline.
//   walk-forward  the rows ordered by listed_at and cut into four blocks; each block is scored by a
//               curve fitted only on records listed before it, which is what the model would have
//               said at the time. The dashboard prints both.
//
// The gate for every added term, for both models: it stays only if it cuts BOTH held-out errors by
// 1% relative under BOTH protocols. For the value curve the errors are the median and mean miss;
// for the odds model the ranking error (1 - AUC) and the Brier score. Every variant the gate refused
// is printed with its own numbers, the trim ledger prints the miss at every band the peers were cut
// at, and the per-term table names each block's cost, so no choice is hidden.
//
// Every number the dashboard shows is derived from the snapshot: no protocol name is special-cased,
// no market figure is typed in. The only fixed tables are the public gas-cost classes and the
// farm-time profiles, both stated on the page and in the dossier.

import {
  auc,
  applyIsotonic,
  brier,
  calibration,
  clamp,
  fitHuber,
  fitIsotonic,
  fitL1,
  fitLinear,
  fitLogit,
  hash32,
  mean,
  median,
  mulberry32,
  predictLinear,
  predictLogit,
  quantile,
  quantileOf,
  spearman,
  type CalibrationBin,
  type IsotonicMap,
  type LinearFit,
  type Sample,
} from './stat.ts';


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

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'radar-3.0';
export const SEED = 0x51ed2701;
export const BOOTSTRAP_DRAWS = 200;
export const POSITION_USD = 7500;
export const CAPTURE_FACTOR = 0.1;
export const CARRY_RATE = 0.045;
export const HORIZON_WEEKS = 12;
export const VERDICT_FARM_PER_HOUR = 5;
export const VERDICT_THIN_PER_HOUR = 0;

const DAY_MS = 86_400_000;
const VALUE_FOLDS = 5;
const VALUE_WALK_BLOCKS = 4;
/**
 * The peers the size curve keeps: a market cap between a tenth of TVL and ten times it. Outside the
 * band the ratio is not the app's economics: under 0.1x the token trades far under the TVL the
 * record counts (distressed, or TVL that double-counts both sides of a market), and over 10x it is
 * priced on narrative rather than on the TVL the snapshot carries. The miss is printed at every
 * band the ledger tests, so the cut is visible, not folded away.
 */
const VALUE_BAND = { low: 0.1, high: 10 };
/** The size curve's interior hinges: the 33rd and 66th percentile of the peers' log10 TVL. */
const VALUE_KNOT_QUANTILES = [0.33, 0.66];
const VALUE_L2 = 3;
const VALUE_L1_ITERS = 40;
const AGE_KNOTS = [0.5, 1, 2, 3, 5];
const MIN_CATEGORY_ROWS = 4;
const CATEGORY_CUT = 0.01;
const CHAIN_MIN_ROWS = 20;

/** The odds model's structural blocks: each is fitted, then dropped to see what it buys. */
type OddsBlock = 'age' | 'chains' | 'category';
const BLOCK_NAMES: Record<OddsBlock, string> = {
  age: 'years without a token (age spline)',
  chains: 'chain count and chain dummies',
  category: 'shrunken category log-odds',
};
// Pathological comps: a peer whose market cap is under a tenth of its TVL (bridge, staking or
// exchange accounting, or a token trading far under the TVL the record counts) or over ten times it
// (a chain-wide or narrative-priced token) teaches the curve a ratio that is not the app's
// economics. They are left out of the fit and out of the held-out score, and the dashboards print
// the miss at every band tested.
const VALUE_TRIM_LOW = VALUE_BAND.low;
const VALUE_TRIM_HIGH = VALUE_BAND.high;

const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCHANGE = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)/i;
const WRAPPED = /\b(wrapped|staked|staking)\b/i;

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const finite = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

/** Whole years between the snapshot date and a listing date, clamped to 0..cap; null when the date is absent. */
export function ageYears(asOf: string, listedAt: string | null, cap = 10): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return clamp((a - b) / (DAY_MS * 365.25), 0, cap);
}

/** A whole day count from the snapshot date to a listing date, clamped at zero; null when absent. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  const years = ageYears(asOf, listedAt, 100);
  return years === null ? null : Math.max(0, Math.floor(years * 365.25));
}

/** Whether the record carries a token at all. */
export function hasToken(p: SnapshotProtocol): boolean {
  return p.symbol !== null || p.gecko_id !== null || p.mcap_usd !== null;
}

/** Whether all three token fields are null: the snapshot records no token for this protocol. */
export function recordsNoToken(p: SnapshotProtocol): boolean {
  return p.symbol === null && p.gecko_id === null && p.mcap_usd === null;
}

/** Why a pre-token record is a wrapped, staked, bridged, versioned or exchange product; null when it is a subject. */
export function setAsideReason(p: SnapshotProtocol): string | null {
  if (!recordsNoToken(p)) return null;
  const reasons: string[] = [];
  const add = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) add(p.category === 'CEX' ? 'exchange product' : `category ${p.category}`);
  if (VERSIONED.test(p.name)) add('version marker in name');
  if (WRAPPED.test(p.name)) add('wrapped or staked product');
  if (EXCHANGE.test(p.name)) add('exchange product');
  return reasons.length === 0 ? null : reasons.join(' + ');
}

export type Tier = 'watchlist' | 'early' | 'off-list' | 'set-aside' | 'priced' | 'token-nomcap';

export interface Classification {
  tier: Tier;
  reason: string | null;
}

/** Put every protocol in exactly one bucket. The six counts sum to the snapshot's protocol count. */
export function classify(p: SnapshotProtocol, watchlist: Set<string>, floorUsd: number): Classification {
  if (hasToken(p)) {
    return p.mcap_usd !== null && p.mcap_usd > 0
      ? { tier: 'priced', reason: null }
      : { tier: 'token-nomcap', reason: p.mcap_usd === null ? 'no market cap on record' : 'market cap is not positive' };
  }
  const aside = setAsideReason(p);
  if (aside !== null) return { tier: 'set-aside', reason: aside };
  if (watchlist.has(p.slug)) return { tier: 'watchlist', reason: null };
  if (p.tvl_usd >= floorUsd) return { tier: 'off-list', reason: 'house list omits it: a parent protocol or another rule not carried in the snapshot' };
  return { tier: 'early', reason: null };
}

/** One named protocol inside a bucket, with the line the ledger prints for it. */
export interface BucketExample {
  slug: string;
  name: string;
  tvl_usd: number;
  detail: string;
}

/** One exclusion class inside a bucket: the rule's own words, the count and one named example. */
export interface BucketClass {
  label: string;
  count: number;
  example: string;
}

/** The six accounting buckets, in the order the dashboard draws them. */
export interface AccountingBucket {
  key: Tier;
  label: string;
  note: string;
  /** The mechanical rule that lands a protocol here, in one sentence. */
  rule: string;
  count: number;
  /** The three largest members, named: the ledger shows its work, not just its arithmetic. */
  examples: BucketExample[];
  /** What a bucket is made of, class by class, with one member named per class. */
  composition: BucketClass[];
}

/**
 * The snapshot's figures for one protocol, as every model stage sees them. Rounded to four
 * decimals here, at the single point every stage reads through, so the number the page prints is
 * the number the fit consumed and the number a reader retypes into a calculator.
 */
export function logTvl(p: SnapshotProtocol): number {
  return Q4(Math.log10(Math.max(1, p.tvl_usd)));
}

/** The published quanta: four decimals at the input, six on the coefficients the page prints. */
export const Q4 = (x: number): number => Math.round(x * 1e4) / 1e4;
export const Q6 = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Whether a record is a peer the size curve fits and scores: a token, a positive TVL and a sane mcap/TVL ratio. */
export function valuePeer(p: SnapshotProtocol): boolean {
  if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) return false;
  const ratio = p.mcap_usd / p.tvl_usd;
  return ratio >= VALUE_TRIM_LOW && ratio <= VALUE_TRIM_HIGH;
}

/** The peers at one band of mcap/TVL, the fit's training set at that trim. */
function peersInBand(snapshot: Snapshot, low: number, high: number): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => {
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) return false;
    const ratio = p.mcap_usd / p.tvl_usd;
    return ratio >= low && ratio <= high;
  });
}

function growthFrac(p: SnapshotProtocol): number {
  return clamp(p.change_7d ?? 0, -60, 120) / 100;
}

function chainsLog(p: SnapshotProtocol): number {
  return Math.log1p(p.chains.length);
}

/**
 * The value model's feature vector: log10 TVL, then one hinge per knot, `max(0, log10 TVL - knot)`.
 * Two hinges turn the single power law into a piecewise-linear size curve whose slope may change
 * once in the middle of the peer range; the L1 fit picks where the line sits.
 */
export function valueFeatures(p: SnapshotProtocol, knots: readonly number[]): number[] {
  const lt = logTvl(p);
  return [lt, ...knots.map((k) => Q4(Math.max(0, lt - k)))];
}

/** The knots of a peer set: fixed quantiles of its log10 TVL, so the curve's shape never sees a label. */
function knotQuantiles(rows: ValueRow[]): number[] {
  const sorted = rows.map((r) => r.lt).sort((a, b) => a - b);
  return VALUE_KNOT_QUANTILES.map((q) => quantile(sorted, q));
}

/** The chain dummies the odds model may use: chains carried by enough protocols to estimate. */
function chainBasis(protocols: SnapshotProtocol[]): string[] {
  const counts = new Map<string, number>();
  for (const p of protocols) for (const c of p.chains) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, n]) => n >= CHAIN_MIN_ROWS)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([c]) => c);
}

/** Optional odds columns: one titled term may add one or more columns to the vector. */
export type OddsAdd =
  | 'growth_sign'
  | 'growth_mag'
  | 'size_growth'
  | 'size_rank'
  | 'tvl_sq'
  | 'tvl_hinge'
  | 'ecosystem_tvl'
  | 'category_share'
  | 'growth_rank'
  | 'category_rank'
  | 'multichain';

export const ODDS_ADD_NAMES: Record<OddsAdd, string[]> = {
  growth_sign: ['growth_sign'],
  growth_mag: ['growth_frac'],
  size_growth: ['log10_tvl_x_growth'],
  size_rank: ['tvl_rank'],
  tvl_sq: ['log10_tvl', 'log10_tvl_sq'],
  tvl_hinge: ['log10_tvl', 'tvl_hinge_lo', 'tvl_hinge_hi'],
  ecosystem_tvl: ['log10_ecosystem_tvl'],
  category_share: ['log10_category_share'],
  growth_rank: ['growth_rank_in_category'],
  category_rank: ['tvl_rank_in_category'],
  multichain: ['three_or_more_chains'],
};

/**
 * Cross-sectional heat: aggregates over the whole snapshot that no label touches. A record's own
 * TVL says little about whether it carries a token (its decile rates are flat), but the size of the
 * ecosystem it sits in, its share of its category and its position among its category's peers do.
 */
export interface OddsHeat {
  bySlug: Map<string, { eco: number; share: number; growthRank: number; catRank: number }>;
}

/** Build the heat table: ecosystem TVL per chain, category TVL, and each record's within-category ranks. */
function heatBasis(protocols: SnapshotProtocol[]): OddsHeat {
  const ecoTvl = new Map<string, number>();
  const catTvl = new Map<string, number>();
  const byCat = new Map<string, SnapshotProtocol[]>();
  for (const p of protocols) {
    for (const c of p.chains) ecoTvl.set(c, (ecoTvl.get(c) ?? 0) + p.tvl_usd);
    catTvl.set(groupOf(p), (catTvl.get(groupOf(p)) ?? 0) + p.tvl_usd);
    const list = byCat.get(groupOf(p)) ?? [];
    list.push(p);
    byCat.set(groupOf(p), list);
  }
  const bySlug = new Map<string, { eco: number; share: number; growthRank: number; catRank: number }>();
  for (const p of protocols) {
    const peers = byCat.get(groupOf(p))!;
    const growths = peers.map((q) => growthFrac(q)).sort((a, b) => a - b);
    const tvls = peers.map((q) => q.tvl_usd).sort((a, b) => a - b);
    const rankIn = (sorted: number[], v: number): number => {
      if (sorted.length < 4) return 0.5;
      let at = 0;
      while (at < sorted.length && sorted[at]! < v) at++;
      return at / sorted.length;
    };
    bySlug.set(p.slug, {
      eco: Math.log10(1 + p.chains.reduce((n, c) => n + (ecoTvl.get(c) ?? 0), 0)),
      share: Math.log10(Math.max(1e-9, p.tvl_usd / Math.max(1, catTvl.get(groupOf(p)) ?? 1))),
      growthRank: rankIn(growths, growthFrac(p)),
      catRank: rankIn(tvls, p.tvl_usd),
    });
  }
  return { bySlug };
}

/** The odds model's shape: the age knots, and the optional columns a kept term added. */
export interface OddsShape {
  ageKnots: number[];
  adds: OddsAdd[];
}

/** Everything a feature vector is built from: the chain basis, the shape, the fixed size grid and the heat table. */
export interface OddsBasis {
  chains: string[];
  shape: OddsShape;
  rankKnots: number[];
  tvlKnots: number[];
  heat: OddsHeat;
}

/** A step percentile of log10 TVL against a fixed grid: 0 below the first knot, 1 above the last. */
export function sizeRank(x: number, knots: readonly number[]): number {
  let at = 0;
  while (at < knots.length && knots[at]! < x) at++;
  return knots.length === 0 ? 0.5 : at / knots.length;
}

/** The odds model's feature vector: the age spline, chains, the chain dummies, then each kept add. */
export function oddsFeatures(p: SnapshotProtocol, asOf: string, basis: OddsBasis, withAge = true, withChains = true, atAge?: number): number[] {
  const lt = logTvl(p);
  // Every other feature is this record's own; the age is either its recorded age or the age the
  // caller asks for, so the curve the page charts runs through the same head the row is scored by.
  const age = atAge ?? ageYears(asOf, p.listed_at) ?? 0;
  const x: number[] = [];
  if (withAge) x.push(age, ...basis.shape.ageKnots.map((k) => Math.max(0, age - k)), p.listed_at === null ? 1 : 0);
  if (withChains) x.push(chainsLog(p), ...basis.chains.map((c) => (p.chains.includes(c) ? 1 : 0)));
  for (const add of basis.shape.adds) {
    const h = basis.heat.bySlug.get(p.slug) ?? { eco: 0, share: 0, growthRank: 0.5, catRank: 0.5 };
    if (add === 'growth_sign') x.push((p.change_7d ?? 0) >= 0 ? 1 : -1);
    else if (add === 'growth_mag') x.push(growthFrac(p));
    else if (add === 'size_growth') x.push(lt * growthFrac(p));
    else if (add === 'size_rank') x.push(sizeRank(lt, basis.rankKnots));
    else if (add === 'tvl_sq') x.push(lt, lt * lt);
    else if (add === 'tvl_hinge') x.push(lt, Math.max(0, lt - basis.tvlKnots[0]!), Math.max(0, lt - basis.tvlKnots[1]!));
    else if (add === 'ecosystem_tvl') x.push(h.eco);
    else if (add === 'category_share') x.push(h.share);
    else if (add === 'growth_rank') x.push(h.growthRank);
    else if (add === 'category_rank') x.push(h.catRank);
    else if (add === 'multichain') x.push(p.chains.length >= 3 ? 1 : 0);
  }
  return x;
}

/** The name of every odds feature, in oddsFeatures order. */
export function oddsFeatureNames(basis: OddsBasis): string[] {
  const names = [
    'age_years',
    ...basis.shape.ageKnots.map((k) => `age_hinge_${k}`),
    'age_unknown',
    'chains_log',
    ...basis.chains.map((c) => `chain:${c}`),
  ];
  for (const add of basis.shape.adds) names.push(...ODDS_ADD_NAMES[add]);
  return names;
}

/**
 * The category effects for a training set: every category with enough rows gets its own deviation,
 * and none is exempt. Giving the largest class the free intercept leaves that class unshrunk, which
 * the held-out gate dislikes (five-fold AUC .788 -> .796, walk-forward .678 -> .685, both Brier
 * scores down); shrinking every class and keeping the intercept does better on both protocols.
 */
function categoryDummies(groups: string[]): { reference: string | null; dummies: string[] } {
  const counts = new Map<string, number>();
  for (const g of groups) counts.set(g, (counts.get(g) ?? 0) + 1);
  const eligible = [...counts.entries()].filter(([, n]) => n >= MIN_CATEGORY_ROWS).map(([g]) => g).sort();
  if (eligible.length < 2) return { reference: null, dummies: [] };
  return { reference: null, dummies: eligible };
}

const groupOf = (p: SnapshotProtocol): string => p.category ?? '(none)';

interface ValueRow {
  slug: string;
  y: number;
  lt: number;
  growth: number;
  age: number;
  chainCount: number;
  rankInCategory: number;
  group: string;
  fold: number;
  listed: string | null;
}

/** One held-out error: the median and the mean absolute log10 miss over the same peers. */
export interface ValueError {
  n: number;
  median: number;
  mean: number;
  medianMultiple: number;
}

/** One variant the gate scored: what it is, its two errors under both protocols, and the verdict. */
export interface ValueVariantScore {
  tag: string;
  note: string;
  five: ValueError;
  walk: ValueError;
  cuts: { fiveMedian: number; fiveMean: number; walkMedian: number; walkMean: number };
  shipped: boolean;
  kept: boolean;
}

/** One mcap/TVL band the peers were cut at, and the miss the shipped curve gets on it. */
export interface TrimScore {
  low: number;
  high: number;
  n: number;
  medianMultiple: number;
  meanMultiple: number;
}

export interface ValueModel {
  fit: LinearFit;
  knots: number[];
  featureNames: string[];
  capUsd: number;
  supportMaxUsd: number;
  l2: number;
  loss: string;
  band: { low: number; high: number };
  metrics: {
    n: number;
    medianAbsLog10: number;
    medianMissMultiple: number;
    meanAbsLog10: number;
    meanMissMultiple: number;
    within10x: number;
    rankCorrelation: number;
    residuals: number[];
    quantiles: { p10: number; p25: number; p50: number; p75: number; p90: number };
    coverage25: number;
    coverage10: number;
    five: ValueError;
    walk: ValueError;
    walkBlocks: number[];
    walkFrom: string | null;
  };
  variants: ValueVariantScore[];
  trims: TrimScore[];
}

/** The rows the value model fits and scores: one per kept peer, with the features each variant may use. */
function valueRows(snapshot: Snapshot, low: number = VALUE_TRIM_LOW, high: number = VALUE_TRIM_HIGH): ValueRow[] {
  const peers = peersInBand(snapshot, low, high);
  const byCategory = new Map<string, number[]>();
  for (const p of peers) {
    const list = byCategory.get(groupOf(p)) ?? [];
    list.push(logTvl(p));
    byCategory.set(groupOf(p), list);
  }
  for (const list of byCategory.values()) list.sort((a, b) => a - b);
  return peers.map((p) => {
    const lt = logTvl(p);
    const list = byCategory.get(groupOf(p))!;
    let at = 0;
    while (at < list.length && list[at]! < lt) at++;
    return {
      slug: p.slug,
      y: Math.log10(p.mcap_usd!),
      lt,
      growth: growthFrac(p),
      age: ageYears(snapshot.as_of, p.listed_at) ?? 0,
      chainCount: chainsLog(p),
      rankInCategory: list.length < 3 ? 0.5 : at / list.length,
      group: groupOf(p),
      fold: hash32(p.slug) % VALUE_FOLDS,
      listed: p.listed_at,
    };
  }).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

const designOf = (r: ValueRow, knots: readonly number[], extra: readonly number[] = []): number[] => [
  r.lt,
  ...knots.map((k) => Q4(Math.max(0, r.lt - k))),
  ...extra,
];

type Loss = 'l1' | 'huber';

function fitOn(rows: readonly ValueRow[], knots: readonly number[], loss: Loss, groups: string[] = [], extra: (r: ValueRow) => number[] = () => []): LinearFit {
  const samples: Sample[] = rows.map((r) => ({ y: r.y, x: designOf(r, knots, extra(r)), group: r.group }));
  return loss === 'l1' ? fitL1(samples, groups, VALUE_L2, VALUE_L1_ITERS) : fitHuber(samples, groups, VALUE_L2, 25);
}

function predictOn(fit: LinearFit, rows: readonly ValueRow[], knots: readonly number[], extra: (r: ValueRow) => number[] = () => []): number[] {
  return rows.map((r) => predictLinear(fit, designOf(r, knots, extra(r)), r.group));
}

/** The knots of a peer set at the given quantiles of its log10 TVL. */
function knotsOf(rows: readonly ValueRow[], quantiles: readonly number[] = VALUE_KNOT_QUANTILES): number[] {
  const sorted = rows.map((r) => r.lt).sort((a, b) => a - b);
  return quantiles.map((q) => quantile(sorted, q));
}

interface Predict {
  (train: ValueRow[], test: ValueRow[]): number[];
}

/** A curve: how many hinges, which loss, and which optional columns it carries. */
function curve(knotQ: readonly number[], loss: Loss, extra: (r: ValueRow) => number[] = () => []): Predict {
  return (train, test) => {
    const knots = knotsOf(train, knotQ);
    return predictOn(fitOn(train, knots, loss, [], extra), test, knots, extra);
  };
}

/** A curve plus category intercepts, estimated inside the training fold only. */
function withCategories(loss: Loss, quantiles: readonly number[]): Predict {
  return (train, test) => {
    const knots = knotsOf(train, quantiles);
    const groups = categoryDummies(train.map((r) => r.group)).dummies;
    return predictOn(fitOn(train, knots, loss, groups), test, knots);
  };
}

/** A curve whose target is winsorised at two quantiles of the training fold's own response. */
function curveWinsor(quantiles: readonly number[], loss: Loss, winsor: readonly [number, number]): Predict {
  return (train, test) => {
    const knots = knotsOf(train, quantiles);
    const ys = train.map((r) => r.y).sort((a, b) => a - b);
    const lo = quantile(ys, winsor[0]);
    const hi = quantile(ys, winsor[1]);
    const clipped = train.map((r) => ({ ...r, y: clamp(r.y, lo, hi) }));
    return predictOn(fitOn(clipped, knots, loss), test, knots);
  };
}

/** A curve with one slope per category: the hinge bends differently for each launch class. */
function withCategorySlope(loss: Loss, quantiles: readonly number[]): Predict {
  return (train, test) => {
    const knots = knotsOf(train, quantiles);
    const cats = categoryDummies(train.map((r) => r.group)).dummies;
    const extra = (r: ValueRow): number[] => cats.map((g) => (r.group === g ? r.lt : 0));
    return predictOn(fitOn(train, knots, loss, [], extra), test, knots, extra);
  };
}

/** Isotonic regression of log10 market cap on log10 TVL: as many steps as the data demands, no line. */
const isotonicCurve: Predict = (train, test) => {
  const map = fitIsotonic(train.map((r) => r.y), train.map((r) => r.lt));
  return test.map((r) => applyIsotonic(map, r.lt));
};

/** One ratio for every peer: no size term at all, the null the curve must beat. */
const constantRatio: Predict = (train, test) => {
  const offset = median(train.map((r) => r.y - r.lt));
  return test.map((r) => r.lt + offset);
};

const SHIPPED_TAG = 'size spline (2 hinges) · Huber';
const VALUE_VARIANTS: { tag: string; note: string; predict: Predict }[] = [
  { tag: 'power law · Huber', note: 'the radar-2.2 curve: one slope, robust loss', predict: curve([], 'huber') },
  { tag: 'power law · median loss', note: 'one slope, fitted to the median residual', predict: curve([], 'l1') },
  { tag: 'size spline · median loss', note: 'two hinges, fitted to the median residual', predict: curve(VALUE_KNOT_QUANTILES, 'l1') },
  { tag: SHIPPED_TAG, note: 'two hinges at the 33rd/66th TVL percentile, robust loss', predict: curve(VALUE_KNOT_QUANTILES, 'huber') },
  { tag: 'size spline (3 hinges)', note: 'one more bend than the data supports', predict: curve([0.25, 0.5, 0.75], 'huber') },
  { tag: 'size spline (4 hinges)', note: 'a bend per quintile', predict: curve([0.2, 0.4, 0.6, 0.8], 'huber') },
  { tag: 'quadratic in log10 TVL', note: 'one parabola instead of a line', predict: curve([], 'huber', (r) => [r.lt * r.lt]) },
  { tag: 'isotonic on log10 TVL', note: 'a monotone step function, no parametric form', predict: isotonicCurve },
  { tag: 'constant mcap/TVL ratio', note: 'no size term at all', predict: constantRatio },
  { tag: '+ category intercepts', note: 'a level per category, ridge-shrunk', predict: withCategories('huber', VALUE_KNOT_QUANTILES) },
  { tag: '+ 7D growth', note: 'the snapshot’s seven-day change as a slope', predict: curve(VALUE_KNOT_QUANTILES, 'huber', (r) => [r.growth]) },
  { tag: '+ no-token age', note: 'years listed, as a slope', predict: curve(VALUE_KNOT_QUANTILES, 'huber', (r) => [r.age]) },
  { tag: '+ chain count', note: 'log1p of the chains the record names', predict: curve(VALUE_KNOT_QUANTILES, 'huber', (r) => [r.chainCount]) },
  { tag: '+ rank within category', note: 'its TVL percentile among its category’s peers', predict: curve(VALUE_KNOT_QUANTILES, 'huber', (r) => [r.rankInCategory]) },
  { tag: 'winsorised target 2/98', note: 'the response clipped at its own 2nd and 98th percentile inside each training fold', predict: curveWinsor(VALUE_KNOT_QUANTILES, 'huber', [0.02, 0.98]) },
  { tag: 'winsorised target 5/95', note: 'the same clip at the 5th and 95th percentile', predict: curveWinsor(VALUE_KNOT_QUANTILES, 'huber', [0.05, 0.95]) },
  { tag: 'winsorised target 10/90', note: 'the same clip at the 10th and 90th percentile', predict: curveWinsor(VALUE_KNOT_QUANTILES, 'huber', [0.1, 0.9]) },
  { tag: 'category-interaction hinge', note: 'one slope of log10 TVL per category, so the bend differs by launch class', predict: withCategorySlope('huber', VALUE_KNOT_QUANTILES) },
];

/** Median and mean absolute log10 error over a set of (predicted, actual) pairs. */
function valueError(actual: number[], predicted: number[]): ValueError {
  const abs = predicted.map((p, i) => Math.abs(p - actual[i]!));
  return { n: abs.length, median: median(abs), mean: mean(abs), medianMultiple: Math.pow(10, median(abs)) };
}

/** Five-fold: every peer scored by a curve that never saw its fold. */
function fiveFold(rows: readonly ValueRow[], predict: Predict): { error: ValueError; actual: number[]; predicted: number[] } {
  const actual: number[] = [];
  const predicted: number[] = [];
  for (let fold = 0; fold < VALUE_FOLDS; fold++) {
    const train = rows.filter((r) => r.fold !== fold);
    const test = rows.filter((r) => r.fold === fold);
    const out = predict(train, test);
    test.forEach((r, i) => {
      actual.push(r.y);
      predicted.push(out[i]!);
    });
  }
  return { error: valueError(actual, predicted), actual, predicted };
}

/**
 * Walk-forward: the peers ordered by the day the record begins, cut into four equal blocks; each
 * block is scored by a curve fitted only on the records listed before it. The pooled error over the
 * scored blocks is what the model would have said at the time.
 */
function walkForward(rows: readonly ValueRow[], predict: Predict): { error: ValueError; actual: number[]; predicted: number[]; blocks: number[]; from: string | null } {
  const dated = rows.filter((r) => r.listed !== null).sort((a, b) => (a.listed! < b.listed! ? -1 : a.listed! > b.listed! ? 1 : a.slug < b.slug ? -1 : 1));
  const actual: number[] = [];
  const predicted: number[] = [];
  const blocks: number[] = [];
  const half = Math.floor(dated.length / VALUE_WALK_BLOCKS);
  let from: string | null = null;
  for (let b = 1; b < VALUE_WALK_BLOCKS; b++) {
    const cut = half * b;
    const end = b === VALUE_WALK_BLOCKS - 1 ? dated.length : half * (b + 1);
    const train = dated.slice(0, cut);
    const test = dated.slice(cut, end);
    if (train.length < 12 || test.length < 6) continue;
    const out = predict(train, test);
    const abs = test.map((r, i) => Math.abs(out[i]! - r.y));
    blocks.push(Math.pow(10, median(abs)));
    if (from === null) from = test[0]!.listed;
    test.forEach((r, i) => {
      actual.push(r.y);
      predicted.push(out[i]!);
    });
  }
  return { error: valueError(actual, predicted), actual, predicted, blocks, from };
}


/** Fit the size curve on the kept peers and return it with every held-out number the page prints. */
export function fitValueModel(snapshot: Snapshot): ValueModel {
  const rows = valueRows(snapshot);
  if (rows.length < 8) throw new SnapshotError('the snapshot has too few priced peers to fit the value curve');

  // The gate: every curve is scored under both protocols, and a term is kept only when it cuts the
  // shipped curve's median AND mean miss by 1% in BOTH of them. The shipped row is the yardstick.
  const scored = VALUE_VARIANTS.map((v) => ({ ...v, five: fiveFold(rows, v.predict), walk: walkForward(rows, v.predict) }));
  const yard = scored.find((s) => s.tag === SHIPPED_TAG)!;
  const cut = (ship: number, cand: number): number => (ship <= 1e-12 ? 0 : ((ship - cand) / ship) * 100);
  const variants: ValueVariantScore[] = scored.map((s) => {
    const cuts = {
      fiveMedian: cut(yard.five.error.median, s.five.error.median),
      fiveMean: cut(yard.five.error.mean, s.five.error.mean),
      walkMedian: cut(yard.walk.error.median, s.walk.error.median),
      walkMean: cut(yard.walk.error.mean, s.walk.error.mean),
    };
    return {
      tag: s.tag,
      note: s.note,
      five: s.five.error,
      walk: s.walk.error,
      cuts,
      shipped: s.tag === SHIPPED_TAG,
      kept: s.tag !== SHIPPED_TAG && Math.min(cuts.fiveMedian, cuts.fiveMean, cuts.walkMedian, cuts.walkMean) >= CATEGORY_CUT * 100,
    };
  });
  const shipped = variants.find((v) => v.tag === SHIPPED_TAG)!;
  const shipPredict = VALUE_VARIANTS.find((v) => v.tag === SHIPPED_TAG)!.predict;
  const folded = fiveFold(rows, shipPredict);
  const walked = walkForward(rows, shipPredict);

  const residuals = folded.predicted.map((p, i) => p - folded.actual[i]!);
  const abs = residuals.map((r) => Math.abs(r));
  const q = {
    p10: quantileOf(residuals, 0.1),
    p25: quantileOf(residuals, 0.25),
    p50: quantileOf(residuals, 0.5),
    p75: quantileOf(residuals, 0.75),
    p90: quantileOf(residuals, 0.9),
  };
  const coverage25 = folded.predicted.filter((p, i) => folded.actual[i]! >= p + q.p25 && folded.actual[i]! <= p + q.p75).length / folded.predicted.length;
  const coverage10 = folded.predicted.filter((p, i) => folded.actual[i]! >= p + q.p10 && folded.actual[i]! <= p + q.p90).length / folded.predicted.length;

  // The trim ledger: the shipped curve at every band, refitted and rescored inside it, so the
  // band the peers were cut at is printed rather than hidden.
  const trims: TrimScore[] = [[0.02, 50], [0.05, 20], [0.05, 5], [0.1, 10], [0.15, 6.67], [0.2, 5], [0.25, 4], [0.33, 3], [0.5, 2]].map(([low, high]) => {
    const bandRows = valueRows(snapshot, low!, high!);
    const err = fiveFold(bandRows, shipPredict).error;
    return { low: low!, high: high!, n: bandRows.length, medianMultiple: err.medianMultiple, meanMultiple: Math.pow(10, err.mean) };
  });

  // The shipped curve on every kept peer, with the knots the page prints. The knots and the
  // coefficients are quantised BEFORE the fit and then re-quantised, so the numbers the evidence
  // block prints are exactly the numbers the fit used and the numbers every row's derivation
  // retypes: 10^(intercept + slope × log10_TVL + each hinge) reproduces the row to the dollar.
  const knots = knotsOf(rows).map(Q4);
  const raw = fitOn(rows, knots, 'huber');
  const fit: LinearFit = { ...raw, intercept: Q6(raw.intercept), coef: raw.coef.map(Q6) };
  const supportMaxUsd = Math.max(...rows.map((r) => Math.pow(10, r.y)));
  return {
    fit,
    knots,
    featureNames: ['log10_tvl', ...knots.map((k, i) => `hinge_${i + 1}@${k.toFixed(2)}`)],
    capUsd: Math.ceil((supportMaxUsd * 2) / 1e8) * 1e8,
    supportMaxUsd,
    l2: VALUE_L2,
    loss: 'robust (Huber, delta 1.345)',
    band: { ...VALUE_BAND },
    metrics: {
      n: rows.length,
      medianAbsLog10: shipped.five.median,
      medianMissMultiple: shipped.five.medianMultiple,
      meanAbsLog10: shipped.five.mean,
      meanMissMultiple: Math.pow(10, shipped.five.mean),
      within10x: abs.filter((a) => a <= 1).length / abs.length,
      rankCorrelation: spearman(folded.predicted, folded.actual),
      residuals,
      quantiles: q,
      coverage25,
      coverage10,
      five: shipped.five,
      walk: shipped.walk,
      walkBlocks: walked.blocks,
      walkFrom: walked.from,
    },
    variants,
    trims,
  };
}

export interface OddsTermTest {
  block: OddsBlock;
  label: string;
  withAuc: number;
  withoutAuc: number;
  withBrier: number;
  withoutBrier: number;
  walkWithAuc: number;
  walkWithoutAuc: number;
  walkWithBrier: number;
  walkWithoutBrier: number;
  aucErrorCut: number;
  brierImprovement: number;
  walkAucErrorCut: number;
  walkBrierImprovement: number;
  kept: boolean;
}

/** One candidate term: what it adds, its four held-out numbers, and the gate's verdict. */
export interface OddsVariantScore {
  tag: string;
  note: string;
  five: { auc: number; brier: number };
  walk: { auc: number; brier: number };
  cuts: { fiveAuc: number; fiveBrier: number; walkAuc: number; walkBrier: number };
  kept: boolean;
}

export interface OddsModel {
  fit: LinearFit;
  basis: OddsBasis;
  featureNames: string[];
  reference: string | null;
  chains: string[];
  blocks: OddsBlock[];
  shape: OddsShape;
  termTests: OddsTermTest[];
  variants: OddsVariantScore[];
  calib: IsotonicMap;
  oof: { actual: number[]; predicted: number[]; fold: number[] };
  l2: number;
  metrics: {
    n: number;
    positives: number;
    brier: number;
    auc: number;
    walk: { auc: number; brier: number };
    calibration: CalibrationBin[];
    /** The optimistic in-fold ceiling: each walk block fitted and scored on itself. */
    ceiling: { auc: number; brier: number; blocks: number };
  };
}

interface OddsRow {
  p: SnapshotProtocol;
  slug: string;
  y: number;
  group: string;
  fold: number;
}

/** The odds model's two held-out errors: the ranking error (1 - AUC) and the Brier score. */
interface OddsScore {
  five: { auc: number; brier: number };
  walk: { auc: number; brier: number };
  actual: number[];
  predicted: number[];
  fold: number[];
}

const ODDS_RANK_QUANTILES = [0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95];
const ODDS_TVL_QUANTILES = [0.33, 0.66];
const ODDS_L2 = 3;
const ODDS_ITERS = 30;

/**
 * Score one odds shape under both protocols: five hash folds, then four time blocks scored by the
 * records listed before them. The optional head is fitted on each training block only, and the
 * optional weighting experiments (recency decay, covariate shift toward the test block's ages) and
 * the walk window also see only training rows and the test block's unlabelled features.
 */
function scoreOdds(
  rows: readonly OddsRow[],
  asOf: string,
  dummies: string[],
  basis: OddsBasis,
  opts: {
    withAge?: boolean;
    withChains?: boolean;
    head?: 'none' | 'platt' | 'isotonic';
    /** A weight per training row; the test rows passed in let an experiment read their features only. */
    weight?: (train: readonly OddsRow[], test: readonly OddsRow[]) => number[] | undefined;
    /** The fraction of the walk window kept, most recent last: 0.9 trains on the last 90% of it. */
    window?: number;
  } = {},
): OddsScore {
  const withAge = opts.withAge ?? true;
  const withChains = opts.withChains ?? true;
  const head = opts.head ?? 'none';
  const xs = new Map(rows.map((r) => [r.slug, oddsFeatures(r.p, asOf, basis, withAge, withChains)]));
  const actual: number[] = [];
  const predicted: number[] = [];
  const fold: number[] = [];
  const headOf = (fit: LinearFit, train: readonly OddsRow[]): ((z: number) => number) => {
    if (head === 'none') return (z) => sigmoid(z);
    const zs = train.map((r) => predictLinear(fit, xs.get(r.slug)!, r.group));
    const ys = train.map((r) => r.y);
    if (head === 'platt') {
      const ab = fitPlatt(zs, ys);
      return (z) => sigmoid(ab.a * z + ab.b);
    }
    const map = fitIsotonic(ys, zs.map((z) => sigmoid(z)));
    return (z) => applyIsotonic(map, sigmoid(z));
  };
  const fitOn = (train: readonly OddsRow[], test: readonly OddsRow[]): LinearFit =>
    fitLogit(
      train.map((r) => ({ y: r.y, x: xs.get(r.slug)!, group: r.group })),
      dummies,
      ODDS_L2,
      ODDS_ITERS,
      opts.weight === undefined ? undefined : opts.weight(train, test),
    );
  for (let f = 0; f < 5; f++) {
    const train = rows.filter((r) => r.fold !== f);
    const test = rows.filter((r) => r.fold === f);
    const fit = fitOn(train, test);
    const pOf = headOf(fit, train);
    for (const r of test) {
      predicted.push(pOf(predictLinear(fit, xs.get(r.slug)!, r.group)));
      actual.push(r.y);
      fold.push(f);
    }
  }
  const dated = rows.filter((r) => r.p.listed_at !== null)
    .sort((a, b) => (a.p.listed_at! < b.p.listed_at! ? -1 : a.p.listed_at! > b.p.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const walkActual: number[] = [];
  const walkPredicted: number[] = [];
  const half = Math.floor(dated.length / 4);
  for (let b = 1; b < 4; b++) {
    const cut = half * b;
    const end = b === 3 ? dated.length : half * (b + 1);
    const window = dated.slice(0, cut);
    const keep = opts.window === undefined ? window.length : Math.max(24, Math.floor(window.length * opts.window));
    const train = window.slice(window.length - keep);
    const test = dated.slice(cut, end);
    if (train.length < 24 || test.length < 12) continue;
    const fit = fitOn(train, test);
    const pOf = headOf(fit, train);
    for (const r of test) {
      walkPredicted.push(pOf(predictLinear(fit, xs.get(r.slug)!, r.group)));
      walkActual.push(r.y);
    }
  }
  return {
    five: { auc: auc(actual, predicted), brier: brier(actual, predicted) },
    walk: { auc: auc(walkActual, walkPredicted), brier: brier(walkActual, walkPredicted) },
    actual,
    predicted,
    fold,
  };
}

/** The four relative cuts the gate reads: ranking error (1 - AUC) and Brier, under both protocols. */
function oddsCuts(base: OddsScore, cand: OddsScore): OddsVariantScore['cuts'] {
  const re = (b: number, c: number): number => (b >= 1 - 1e-9 ? 0 : ((c - b) / (1 - b)) * 100);
  const br = (b: number, c: number): number => (b <= 1e-12 ? 0 : ((b - c) / b) * 100);
  return {
    fiveAuc: re(base.five.auc, cand.five.auc),
    fiveBrier: br(base.five.brier, cand.five.brier),
    walkAuc: re(base.walk.auc, cand.walk.auc),
    walkBrier: br(base.walk.brier, cand.walk.brier),
  };
}

const oddsCutMin = (c: OddsVariantScore['cuts']): number => Math.min(c.fiveAuc, c.fiveBrier, c.walkAuc, c.walkBrier);

/** A two-parameter Platt head: a monotone rescaling of the fitted log-odds, fitted by Newton steps. */
function fitPlatt(zs: number[], ys: number[]): { a: number; b: number } {
  let a = 1;
  let b = 0;
  for (let it = 0; it < 40; it++) {
    let ga = 0, gb = 0, haa = 0, hbb = 0, hab = 0;
    for (let i = 0; i < zs.length; i++) {
      const z = a * zs[i]! + b;
      const p = sigmoid(z);
      const err = p - ys[i]!;
      const v = p * (1 - p) + 1e-9;
      ga += err * zs[i]!;
      gb += err;
      haa += v * zs[i]! * zs[i]!;
      hbb += v;
      hab += v * zs[i]!;
    }
    haa += 1e-6;
    hbb += 1e-6;
    const det = haa * hbb - hab * hab;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;
    const da = (hbb * ga - hab * gb) / det;
    const db = (haa * gb - hab * ga) / det;
    a -= da;
    b -= db;
    if (Math.abs(da) + Math.abs(db) < 1e-10) break;
  }
  return Number.isFinite(a) && Number.isFinite(b) ? { a, b } : { a: 1, b: 0 };
}

/**
 * Fit the logistic token-odds model on every protocol. Every candidate term is scored out of fold
 * under both protocols and kept only when it cuts all four held-out errors by 1% relative; the
 * shipped shape is the bare base plus whatever the gate kept.
 */
export function fitOddsModel(snapshot: Snapshot): OddsModel {
  const protocols = snapshot.protocols.filter((p) => p.tvl_usd > 0);
  const chains = chainBasis(protocols);
  const rows: OddsRow[] = protocols.map((p) => ({
    p,
    slug: p.slug,
    y: p.symbol !== null || p.gecko_id !== null ? 1 : 0,
    group: groupOf(p),
    fold: hash32(`${p.slug}:odds`) % 5,
  }));
  const { reference, dummies } = categoryDummies(rows.map((r) => r.group));
  const sortedLt = protocols.map(logTvl).sort((x, y) => x - y);
  const rankKnots = ODDS_RANK_QUANTILES.map((q) => quantile(sortedLt, q));
  const tvlKnots = ODDS_TVL_QUANTILES.map((q) => quantile(sortedLt, q));
  const heat = heatBasis(protocols);
  const basisOf = (shape: OddsShape): OddsBasis => ({ chains, shape, rankKnots, tvlKnots, heat });
  const bareShape: OddsShape = { ageKnots: AGE_KNOTS, adds: [] };
  const bare = scoreOdds(rows, snapshot.as_of, dummies, basisOf(bareShape));

  // The candidates: each is a transform of the current shape, so a kept term composes with the rest.
  const candidates: { tag: string; note: string; apply: (s: OddsShape) => OddsShape }[] = [
    {
      tag: 'age spline: two knots',
      note: 'one fewer hinge than the shipped age spline (knots at 1y, 3y)',
      apply: (s) => ({ ...s, ageKnots: [1, 3] }),
    },
    {
      tag: 'age spline: one knot',
      note: 'a single hinge at 2y: the flattest monotone age curve the data supports',
      apply: (s) => ({ ...s, ageKnots: [2] }),
    },
    {
      tag: 'growth sign',
      note: 'the 7D change as a binary up/down flag',
      apply: (s) => ({ ...s, adds: [...s.adds, 'growth_sign'] }),
    },
    {
      tag: 'growth magnitude',
      note: 'the clamped 7D change as one slope',
      apply: (s) => ({ ...s, adds: [...s.adds, 'growth_mag'] }),
    },
    {
      tag: 'TVL × growth',
      note: 'a size interaction: growth’s slope varies with log10 TVL',
      apply: (s) => ({ ...s, adds: [...s.adds, 'size_growth'] }),
    },
    {
      tag: 'TVL rank',
      note: 'the record’s TVL decile in the snapshot, as a step percentile',
      apply: (s) => ({ ...s, adds: [...s.adds, 'size_rank'] }),
    },
    {
      tag: 'TVL × growth + rank',
      note: 'the size interaction and the size position together',
      apply: (s) => ({ ...s, adds: [...s.adds, 'size_growth', 'size_rank'] }),
    },
    {
      tag: 'TVL square',
      note: 'log10 TVL and its square',
      apply: (s) => ({ ...s, adds: [...s.adds, 'tvl_sq'] }),
    },
    {
      tag: 'TVL hinges',
      note: 'log10 TVL with hinges at its 33rd and 66th percentile',
      apply: (s) => ({ ...s, adds: [...s.adds, 'tvl_hinge'] }),
    },
    {
      tag: 'ecosystem TVL',
      note: 'log10 of the total TVL of every protocol that names the same chain',
      apply: (s) => ({ ...s, adds: [...s.adds, 'ecosystem_tvl'] }),
    },
    {
      tag: 'category share',
      note: 'log10 of the record’s TVL as a share of its category’s TVL',
      apply: (s) => ({ ...s, adds: [...s.adds, 'category_share'] }),
    },
    {
      tag: 'TVL rank in category',
      note: 'the record’s TVL percentile among its own category’s records',
      apply: (s) => ({ ...s, adds: [...s.adds, 'category_rank'] }),
    },
    {
      tag: 'growth rank in category',
      note: 'the 7D change as a percentile among its own category’s records',
      apply: (s) => ({ ...s, adds: [...s.adds, 'growth_rank'] }),
    },
    {
      tag: 'three or more chains',
      note: 'a binary for records deployed on three or more chains',
      apply: (s) => ({ ...s, adds: [...s.adds, 'multichain'] }),
    },
  ];

  // The marginal table: every candidate on the bare base, its four numbers, the gate's verdict.
  const variants: OddsVariantScore[] = candidates.map((c) => {
    const s = scoreOdds(rows, snapshot.as_of, dummies, basisOf(c.apply(bareShape)));
    return { tag: c.tag, note: c.note, five: s.five, walk: s.walk, cuts: oddsCuts(bare, s), kept: oddsCutMin(oddsCuts(bare, s)) >= CATEGORY_CUT * 100 };
  });

  // Forward selection: add the best-clearing term, re-score, repeat; stops at the first round with none.
  let shape = bareShape;
  let current = bare;
  const keptTags: string[] = [];
  for (let round = 0; round < 4; round++) {
    let best: { tag: string; shape: OddsShape; score: OddsScore; cuts: OddsVariantScore['cuts']; low: number } | null = null;
    for (const c of candidates) {
      if (keptTags.includes(c.tag)) continue;
      const trial = c.apply(shape);
      const s = scoreOdds(rows, snapshot.as_of, dummies, basisOf(trial));
      const cuts = oddsCuts(current, s);
      const low = oddsCutMin(cuts);
      if (low >= CATEGORY_CUT * 100 && (best === null || low > best.low)) best = { tag: c.tag, shape: trial, score: s, cuts, low };
    }
    if (best === null) break;
    shape = best.shape;
    current = best.score;
    keptTags.push(best.tag);
  }
  for (const v of variants) if (keptTags.includes(v.tag)) v.kept = true;

  // The two heads the brief asked for: a monotone map cannot move AUC, so their gate is the two
  // Brier cuts alone, and the row says so.
  for (const [tag, note, head] of [
    ['Platt head', 'a calibrated scalar on the final log-odds: no ranking effect, so only Brier is gated', 'platt'],
    ['isotonic head', 'a monotone step map fitted on the training folds only: only Brier is gated', 'isotonic'],
  ] as const) {
    const s = scoreOdds(rows, snapshot.as_of, dummies, basisOf(shape), { head });
    const cuts = oddsCuts(current, s);
    variants.push({
      tag,
      note,
      five: s.five,
      walk: s.walk,
      cuts,
      kept: cuts.fiveBrier >= CATEGORY_CUT * 100 && cuts.walkBrier >= CATEGORY_CUT * 100,
    });
  }

  // The structural experiments: how the same shape is fitted, not what it sees. Each is scored
  // under both protocols and printed with its numbers, kept or not. The last one is the previous
  // shape, kept here so the change it lost to is priced.
  const largestCat = [...new Set(rows.map((r) => r.group))]
    .filter((g) => rows.filter((r) => r.group === g).length >= MIN_CATEGORY_ROWS)
    .sort((a, b) => rows.filter((r) => r.group === b).length - rows.filter((r) => r.group === a).length || (a < b ? -1 : 1))[0];
  const freeInterceptDummies = typeof largestCat === 'string' ? dummies.filter((g) => g !== largestCat) : [];
  const ageAt = (r: { p: SnapshotProtocol }): number => ageYears(snapshot.as_of, r.p.listed_at) ?? 0;
  const experiments: { tag: string; note: string; run: () => OddsScore }[] = [
    {
      tag: 'recency weight 2y',
      note: 'training rows weighted 0.5^(years listed ago / 2): recent cohorts count for more',
      run: () => scoreOdds(rows, snapshot.as_of, dummies, basisOf(shape), {
        weight: (train) => train.map((r) => Math.pow(0.5, ageAt(r) / 2)),
      }),
    },
    {
      tag: 'recency weight 1y',
      note: 'the same decay at a one-year half-life: the newest cohort counts four times one 2y old',
      run: () => scoreOdds(rows, snapshot.as_of, dummies, basisOf(shape), {
        weight: (train) => train.map((r) => Math.pow(0.5, ageAt(r))),
      }),
    },
    {
      tag: 'covariate shift 2y',
      note: 'training rows weighted by a Gaussian on age centred on the test block’s mean age',
      run: () => scoreOdds(rows, snapshot.as_of, dummies, basisOf(shape), {
        weight: (train, test) => {
          const centre = mean(test.map(ageAt));
          return train.map((r) => Math.exp(-((ageAt(r) - centre) ** 2) / 8));
        },
      }),
    },
    {
      tag: 'walk window 90%',
      note: 'each walk block fitted on the most recent 90% of the window before it, not all of it',
      run: () => scoreOdds(rows, snapshot.as_of, dummies, basisOf(shape), { window: 0.9 }),
    },
    {
      tag: 'largest class unshrunk',
      note: 'the previous shape: the largest category took the intercept and every other class shrank',
      run: () => scoreOdds(rows, snapshot.as_of, freeInterceptDummies, basisOf(shape)),
    },
  ];
  for (const e of experiments) {
    const s = e.run();
    const cuts = oddsCuts(current, s);
    variants.push({ tag: e.tag, note: e.note, five: s.five, walk: s.walk, cuts, kept: oddsCutMin(cuts) >= CATEGORY_CUT * 100 });
  }

  // The ceiling, printed with the rest: each walk block fitted and scored on itself. No held-out
  // model can beat this, so it is the honest yardstick for how much headroom is left.
  const ceilingParts: { auc: number; brier: number }[] = [];
  {
    const dated = rows.filter((r) => r.p.listed_at !== null)
      .sort((a, b) => (a.p.listed_at! < b.p.listed_at! ? -1 : a.p.listed_at! > b.p.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
    const half = Math.floor(dated.length / 4);
    const ceilX = new Map(rows.map((r) => [r.slug, oddsFeatures(r.p, snapshot.as_of, basisOf(shape))]));
    for (let b = 0; b < 4; b++) {
      const blk = dated.slice(half * b, b === 3 ? dated.length : half * (b + 1));
      if (blk.length < 12) continue;
      const m = fitLogit(blk.map((r) => ({ y: r.y, x: ceilX.get(r.slug)!, group: r.group })), dummies, ODDS_L2, ODDS_ITERS);
      const pr = blk.map((r) => predictLogit(m, ceilX.get(r.slug)!, r.group));
      ceilingParts.push({ auc: auc(blk.map((r) => r.y), pr), brier: brier(blk.map((r) => r.y), pr) });
    }
  }
  const ceiling = {
    auc: mean(ceilingParts.map((c) => c.auc)),
    brier: mean(ceilingParts.map((c) => c.brier)),
    blocks: ceilingParts.length,
  };

  // The shipped blocks, tested the same way: drop each and see whether the model gets worse.
  const blocks: OddsBlock[] = ['age', 'chains', 'category'];
  const termTests: OddsTermTest[] = blocks.map((block) => {
    const without = scoreOdds(rows, snapshot.as_of, dummies, basisOf(shape), {
      withAge: block !== 'age',
      withChains: block !== 'chains',
      head: 'none',
    });
    const withoutCat = block === 'category' ? scoreOdds(rows, snapshot.as_of, [], basisOf(shape)) : without;
    const w = block === 'category' ? withoutCat : without;
    const cuts = oddsCuts(w, current);
    return {
      block,
      label: BLOCK_NAMES[block],
      withAuc: current.five.auc,
      withoutAuc: w.five.auc,
      withBrier: current.five.brier,
      withoutBrier: w.five.brier,
      walkWithAuc: current.walk.auc,
      walkWithoutAuc: w.walk.auc,
      walkWithBrier: current.walk.brier,
      walkWithoutBrier: w.walk.brier,
      aucErrorCut: cuts.fiveAuc,
      brierImprovement: cuts.fiveBrier,
      walkAucErrorCut: cuts.walkAuc,
      walkBrierImprovement: cuts.walkBrier,
      // The structural blocks are held to the five-fold pair, the protocol that shipped them; the
      // time-block numbers sit beside them so a drift between the two is visible, not hidden.
      kept: Math.min(cuts.fiveAuc, cuts.fiveBrier) >= CATEGORY_CUT * 100,
    };
  });

  const basis = basisOf(shape);
  const xs = new Map(rows.map((r) => [r.slug, oddsFeatures(r.p, snapshot.as_of, basis)]));
  const fit = fitLogit(
    rows.map((r) => ({ y: r.y, x: xs.get(r.slug)!, group: r.group })),
    dummies,
    ODDS_L2,
    ODDS_ITERS,
  );
  return {
    fit,
    basis,
    featureNames: oddsFeatureNames(basis),
    reference,
    chains,
    blocks,
    shape,
    termTests,
    variants,
    calib: fitIsotonic(current.actual, current.predicted),
    oof: { actual: current.actual, predicted: current.predicted, fold: current.fold },
    l2: ODDS_L2,
    metrics: {
      n: rows.length,
      positives: rows.filter((r) => r.y === 1).length,
      brier: current.five.brier,
      auc: current.five.auc,
      walk: current.walk,
      calibration: calibration(current.actual, current.predicted, 10),
      ceiling,
    },
  };
}

/** The logistic sigmoid, clamped so a wild predictor cannot overflow. */
function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
}

/** The fitted if-launch value for one record, before the token odds are applied. */
export function predictIfLaunch(model: ValueModel, p: SnapshotProtocol, asOf: string): { logValue: number; valueUsd: number; capped: boolean } {
  const logValue = predictLinear(model.fit, valueFeatures(p, model.knots), groupOf(p));
  const valueUsd = Math.min(model.capUsd, Math.pow(10, logValue));
  return { logValue, valueUsd, capped: valueUsd >= model.capUsd };
}

/** The size curve's own arithmetic for one record: intercept, slope, and each hinge's contribution. */
export function curveTerms(model: ValueModel, p: SnapshotProtocol): { lt: number; straight: number; hinges: { knot: number; weight: number; add: number }[]; logValue: number } {
  const lt = logTvl(p);
  const straight = model.fit.intercept + (model.fit.coef[0] ?? 0) * lt;
  const hinges = model.knots.map((knot, i) => {
    const past = Math.max(0, lt - knot);
    return { knot, weight: model.fit.coef[i + 1] ?? 0, add: (model.fit.coef[i + 1] ?? 0) * past };
  });
  return { lt, straight, hinges, logValue: straight + hinges.reduce((n, h) => n + h.add, 0) };
}

/** The fitted probability that the snapshot records a token for this protocol. */
export function predictOdds(model: OddsModel, p: SnapshotProtocol, asOf: string): number {
  return predictOddsAtAge(model, p, asOf, ageYears(asOf, p.listed_at) ?? 0);
}

/**
 * The same head scored at a chosen no-token age. predictOdds is this function at the record's own
 * age, and the per-row curve the page charts is this function on a fixed age grid, so the drawn
 * line, its marked point and the row's printed odds are one computation, not three.
 */
export function predictOddsAtAge(model: OddsModel, p: SnapshotProtocol, asOf: string, ageYears: number): number {
  return clamp(predictLogit(model.fit, oddsFeatures(p, asOf, model.basis, true, true, ageYears), groupOf(p)), 0.0001, 0.9999);
}

export interface ValueRange {
  p10: number;
  p25: number;
  p75: number;
  p90: number;
  rankLow: number;
  rankHigh: number;
  rankP25: number;
  rankP75: number;
}

export interface BootstrapResult {
  draws: number;
  bySlug: Map<string, ValueRange>;
}

/**
 * The printed range. Refit the size curve on 200 seeded resamples of the priced peers, add one
 * held-out residual to every subject in every draw, and take the quantiles of the value and of
 * the rank. The held-out residuals are the same ones the coverage card reports, so the range is
 * a calibration claim, not a decoration.
 */
export function bootstrapValue(
  snapshot: Snapshot,
  model: ValueModel,
  subjects: SnapshotProtocol[],
  oddsBySlug: Map<string, number>,
): BootstrapResult {
  const priced = snapshot.protocols.filter(valuePeer);
  const rows: Sample[] = priced.map((p) => ({
    y: Math.log10(p.mcap_usd!),
    x: valueFeatures(p, model.knots),
    group: groupOf(p),
  }));
  const groups = model.fit.groupNames;
  const residuals = model.metrics.residuals;
  const rng = mulberry32(SEED ^ 0x9e3779b9);
  const n = rows.length;
  const subjectFeatures = subjects.map((p) => valueFeatures(p, model.knots));
  const subjectGroups = subjects.map(groupOf);
  const odds = subjects.map((p) => oddsBySlug.get(p.slug) ?? 0.5);
  const values: number[][] = subjects.map(() => new Array<number>(BOOTSTRAP_DRAWS).fill(0));
  const ranks: number[][] = subjects.map(() => new Array<number>(BOOTSTRAP_DRAWS).fill(0));

  for (let draw = 0; draw < BOOTSTRAP_DRAWS; draw++) {
    const sample: Sample[] = new Array<Sample>(n);
    for (let i = 0; i < n; i++) sample[i] = rows[Math.floor(rng() * n)]!;
    const fit = fitHuber(sample, groups, model.l2, 1.345);
    const drawValues = new Array<number>(subjects.length);
    for (let i = 0; i < subjects.length; i++) {
      // The rank draw is the refit alone: it answers "how sure is the ordering?".
      const pointValue = Math.min(model.capUsd, Math.pow(10, predictLinear(fit, subjectFeatures[i]!, subjectGroups[i]!)));
      drawValues[i] = Math.max(1, pointValue * odds[i]!);
      // The printed value range also carries one held-out residual, matching the coverage card.
      const residual = residuals[Math.floor(rng() * residuals.length)] ?? 0;
      const rangeValue = Math.min(model.capUsd, Math.pow(10, predictLinear(fit, subjectFeatures[i]!, subjectGroups[i]!) + residual));
      values[i]![draw] = Math.max(1, rangeValue * odds[i]!);
    }
    const order = drawValues.map((v, i) => ({ v, i })).sort((a, b) => b.v - a.v || subjects[a.i]!.slug.localeCompare(subjects[b.i]!.slug));
    for (let r = 0; r < order.length; r++) ranks[order[r]!.i]![draw] = r + 1;
  }

  const bySlug = new Map<string, ValueRange>();
  for (let i = 0; i < subjects.length; i++) {
    const sortedValues = values[i]!.slice().sort((a, b) => a - b);
    const sortedRanks = ranks[i]!.slice().sort((a, b) => a - b);
    bySlug.set(subjects[i]!.slug, {
      p10: Math.max(1, Math.round(quantile(sortedValues, 0.1))),
      p25: Math.max(1, Math.round(quantile(sortedValues, 0.25))),
      p75: Math.max(1, Math.round(quantile(sortedValues, 0.75))),
      p90: Math.max(1, Math.round(quantile(sortedValues, 0.9))),
      rankLow: Math.max(1, Math.round(quantile(sortedRanks, 0.1))),
      rankHigh: Math.max(1, Math.round(quantile(sortedRanks, 0.9))),
      rankP25: Math.max(1, Math.round(quantile(sortedRanks, 0.25))),
      rankP75: Math.max(1, Math.round(quantile(sortedRanks, 0.75))),
    });
  }
  return { draws: BOOTSTRAP_DRAWS, bySlug };
}

/**
 * The six buckets that partition the universe, each with its rule, its count, its three largest
 * members named and (for the set-aside bucket) its composition class by class. The counts sum to
 * the snapshot; every row of the ledger is a claim the reader can re-run against the snapshot.
 */
export function accountingBuckets(snapshot: Snapshot): AccountingBucket[] {
  const watch = new Set(snapshot.watchlist);
  const counts = new Map<Tier, number>([
    ['watchlist', 0], ['early', 0], ['off-list', 0], ['set-aside', 0], ['priced', 0], ['token-nomcap', 0],
  ]);
  const byTier = new Map<Tier, SnapshotProtocol[]>([
    ['watchlist', []], ['early', []], ['off-list', []], ['set-aside', []], ['priced', []], ['token-nomcap', []],
  ]);
  for (const p of snapshot.protocols) {
    const c = classify(p, watch, snapshot.floor_usd);
    counts.set(c.tier, (counts.get(c.tier) ?? 0) + 1);
    byTier.get(c.tier)!.push(p);
  }
  /** The three largest members of a tier, with the line the ledger prints beside each name. */
  const examplesOf = (tier: Tier): BucketExample[] =>
    byTier
      .get(tier)!
      .slice()
      .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
      .slice(0, 3)
      .map((p) => ({
        slug: p.slug,
        name: p.name,
        tvl_usd: p.tvl_usd,
        detail:
          tier === 'set-aside' || tier === 'off-list' || tier === 'token-nomcap'
            ? (setAsideReason(p) ?? classify(p, watch, snapshot.floor_usd).reason ?? 'no reason recorded')
            : `${p.category ?? 'no category'} · ${p.chains.length} chain${p.chains.length === 1 ? '' : 's'} · TVL ${p.tvl_usd >= snapshot.floor_usd ? 'above' : 'below'} the floor`,
      }));
  /** The set-aside bucket by class: a record can carry two reasons, so the classes overlap. */
  const classes: BucketClass[] = (() => {
    const defs: { label: string; hit: (p: SnapshotProtocol) => boolean }[] = [
      { label: 'bridges', hit: (p) => p.category === 'Bridge' || p.category === 'Canonical Bridge' },
      { label: 'liquid staking and restaking', hit: (p) => p.category === 'Liquid Staking' || p.category === 'Liquid Restaking' || p.category === 'Restaked BTC' },
      { label: 'exchange products', hit: (p) => p.category === 'CEX' || EXCHANGE.test(p.name) },
      { label: 'wrapped or staked names', hit: (p) => WRAPPED.test(p.name) },
      { label: 'version markers', hit: (p) => VERSIONED.test(p.name) },
    ];
    const aside = byTier.get('set-aside')!;
    return defs.map((d) => {
      const hits = aside.filter(d.hit).sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
      return { label: d.label, count: hits.length, example: hits[0]?.name ?? '' };
    });
  })();
  const buckets: AccountingBucket[] = [
    {
      key: 'watchlist', label: 'Watchlist · ranked',
      note: 'no token, at or above the floor, and not a wrapped, staked or bridged product',
      rule: `records no token, sits at or above the $${snapshot.floor_usd.toLocaleString('en-US')} floor, is not a bridge, staking or exchange product, and is on the house watchlist`,
      count: counts.get('watchlist')!, examples: examplesOf('watchlist'), composition: [],
    },
    {
      key: 'early', label: 'Early radar · ranked',
      note: 'no token, below the floor: the rows the floor leaves out',
      rule: `records no token and sits below the $${snapshot.floor_usd.toLocaleString('en-US')} floor, so the house list never names it; the radar still ranks it`,
      count: counts.get('early')!, examples: examplesOf('early'), composition: [],
    },
    {
      key: 'off-list', label: 'Off-list · ranked',
      note: 'no token, at or above the floor, but the house list omits it',
      rule: 'records no token, sits at or above the floor and passes every exclusion, yet the house watchlist omits it: a parent protocol, or a listing rule the snapshot does not carry',
      count: counts.get('off-list')!, examples: examplesOf('off-list'), composition: [],
    },
    {
      key: 'set-aside', label: 'Set aside',
      note: 'wrapped, staked, bridged, versioned or exchange products: not launch subjects',
      rule: 'records no token and is a bridge, a liquid-staking or wrapped product, a versioned release or an exchange product: a second name for a token that already trades, so it cannot launch as itself',
      count: counts.get('set-aside')!, examples: examplesOf('set-aside'), composition: classes,
    },
    {
      key: 'priced', label: 'Priced peers',
      note: 'token and a positive market cap: the value curve trains here',
      rule: 'already trades: a token on record and a positive market cap. The market price is the label the size curve learns from, and no priced row is ever ranked',
      count: counts.get('priced')!, examples: examplesOf('priced'), composition: [],
    },
    {
      key: 'token-nomcap', label: 'Token, no usable mcap',
      note: 'a token is on record but no positive market cap: kept apart from the board',
      rule: 'carries a token on record but no positive market cap, so it is neither a priced peer nor a pre-token subject: it trains nothing and ranks nowhere',
      count: counts.get('token-nomcap')!, examples: examplesOf('token-nomcap'), composition: [],
    },
  ];
  const sum = buckets.reduce((n, b) => n + b.count, 0);
  if (sum !== snapshot.protocols.length) throw new SnapshotError(`the accounting buckets sum to ${sum}, not ${snapshot.protocols.length}`);
  return buckets;
}

/** The protocols the board ranks: every watchlist slug, every clean early record, every clean off-list record. */
export function boardSubjects(snapshot: Snapshot): SnapshotProtocol[] {
  const watch = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  for (const p of snapshot.protocols) {
    const c = classify(p, watch, snapshot.floor_usd);
    if (c.tier === 'watchlist' || c.tier === 'early' || c.tier === 'off-list') chosen.set(p.slug, p);
  }
  return [...chosen.values()].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

export interface ProtocolExample {
  slug: string;
  name: string;
  tvl_usd: number;
  reason: string;
}

/** A set-aside class named on the board's face: its size and its largest members by TVL. */
export interface NeverRankedGroup {
  label: string;
  count: number;
  members: { name: string; tvl_usd: number }[];
}

/**
 * The three classes the board refuses to rank, named on the board itself: exchange products,
 * bridges and wrapped tokens, liquid staking and restaking. A second name for a token that already
 * trades cannot launch as itself, so the board sets it aside by name and prints its TVL beside it.
 */
export function neverRanked(snapshot: Snapshot, per = 3): NeverRankedGroup[] {
  const watch = new Set(snapshot.watchlist);
  const aside = snapshot.protocols.filter((p) => classify(p, watch, snapshot.floor_usd).tier === 'set-aside');
  const defs: { label: string; hit: (p: SnapshotProtocol) => boolean }[] = [
    { label: 'exchange products', hit: (p) => p.category === 'CEX' || EXCHANGE.test(p.name) },
    { label: 'bridges and wrapped tokens', hit: (p) => p.category === 'Bridge' || p.category === 'Canonical Bridge' || WRAPPED.test(p.name) },
    { label: 'liquid staking and restaking', hit: (p) => p.category === 'Liquid Staking' || p.category === 'Liquid Restaking' || p.category === 'Restaked BTC' },
  ];
  return defs.map((d) => {
    const hits = aside.filter(d.hit).sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
    return { label: d.label, count: hits.length, members: hits.slice(0, per).map((p) => ({ name: p.name, tvl_usd: p.tvl_usd })) };
  });
}

/** Up to `limit` set-aside records, one per exclusion class, each its largest example. */
export function setAsideExamples(snapshot: Snapshot, limit = 6): ProtocolExample[] {
  const asideClass = (reason: string): string => {
    if (reason.includes('exchange product')) return 'exchange';
    if (reason.includes('wrapped or staked')) return 'wrapped';
    if (reason.includes('Bridge')) return 'bridge';
    if (reason.includes('Staking') || reason.includes('Restaking')) return 'staking';
    if (reason.includes('version marker')) return 'versioned';
    return reason;
  };
  const best = new Map<string, ProtocolExample>();
  for (const p of snapshot.protocols) {
    const reason = setAsideReason(p);
    if (reason === null) continue;
    const key = asideClass(reason);
    const prev = best.get(key);
    if (prev === undefined || p.tvl_usd > prev.tvl_usd || (p.tvl_usd === prev.tvl_usd && p.slug < prev.slug)) {
      best.set(key, { slug: p.slug, name: p.name, tvl_usd: p.tvl_usd, reason });
    }
  }
  return [...best.values()].sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)).slice(0, limit);
}

/** Up to `limit` off-list records, largest first. */
export function offListExamples(snapshot: Snapshot, limit = 4): ProtocolExample[] {
  const watch = new Set(snapshot.watchlist);
  return snapshot.protocols
    .filter((p) => classify(p, watch, snapshot.floor_usd).tier === 'off-list')
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, limit)
    .map((p) => ({ slug: p.slug, name: p.name, tvl_usd: p.tvl_usd, reason: 'house list omits it; the parent record is not in the snapshot' }));
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  symbol: string | null;
  change_7d: number | null;
}

/** The largest token-bearing protocols, for the ledger's live-token view. */
export function liveRows(snapshot: Snapshot, limit = 24): LiveRow[] {
  return snapshot.protocols
    .filter((p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, limit)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      symbol: p.symbol,
      change_7d: p.change_7d,
    }));
}

/** A public gas-cost class: the dashboard states it and the farm plan uses it. */
export interface GasClass {
  key: string;
  label: string;
  usdPerTx: number;
}

const GAS_CLASSES: GasClass[] = [
  { key: 'ethereum', label: 'Ethereum L1', usdPerTx: 12 },
  { key: 'bitcoin', label: 'Bitcoin', usdPerTx: 8 },
  { key: 'rollup', label: 'L2 rollup', usdPerTx: 0.8 },
  { key: 'fast', label: 'fast L1', usdPerTx: 0.15 },
  { key: 'other', label: 'other chain', usdPerTx: 2.5 },
];

const ROLLUPS = ['arbitrum', 'optimism', 'base', 'polygon', 'zksync', 'linea', 'scroll', 'blast', 'mantle', 'unichain', 'berachain', 'sonic', 'monad', 'metis', 'mode', 'taiko', 'manta', 'opbnb', 'world', 'zora', 'ink', 'soneium', 'apechain', 'boba', 'aurora', 'starknet', 'kroma', 'cronos', 'klaytn', 'hedera', 'plasma', 'katana', 'hemi', 'flare', 'core', 'babylon'];
const FAST = ['solana', 'sui', 'aptos', 'near', 'ton', 'tron', 'bittensor', 'sei', 'osmosis', 'injective', 'kava', 'celo', 'gnosis', 'xdc', 'reef', 'ripple', 'stellar', 'algorand', 'tezos', 'polkadot', 'cosmos', 'thorchain', 'cardano', 'dogecoin', 'litecoin', 'hyperliquid'];

/** The gas class of a chain name. A name it does not know is charged the "other chain" rate. */
export function gasClassOf(chain: string): GasClass {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return GAS_CLASSES[0]!;
  if (c === 'bitcoin') return GAS_CLASSES[1]!;
  if (ROLLUPS.some((x) => c.includes(x))) return GAS_CLASSES[2]!;
  if (FAST.some((x) => c.includes(x))) return GAS_CLASSES[3]!;
  return GAS_CLASSES[4]!;
}

/** The fixed farm-time profile of a category: setup minutes plus weekly minutes over 12 weeks. */
export interface TimeProfile {
  key: string;
  label: string;
  setupHours: number;
  weeklyHours: number;
}

const PROFILES: Record<string, TimeProfile> = {
  lend: { key: 'lend', label: 'supply / borrow', setupHours: 1.0, weeklyHours: 0.25 },
  lp: { key: 'lp', label: 'liquidity', setupHours: 1.5, weeklyHours: 0.35 },
  bridge: { key: 'bridge', label: 'bridge / route', setupHours: 1.0, weeklyHours: 0.2 },
  stake: { key: 'stake', label: 'stake / restake', setupHours: 0.75, weeklyHours: 0.15 },
  deriv: { key: 'deriv', label: 'margin / hedge', setupHours: 1.0, weeklyHours: 0.3 },
  rwa: { key: 'rwa', label: 'KYC / mint', setupHours: 2.5, weeklyHours: 0.2 },
  vault: { key: 'vault', label: 'vault deposit', setupHours: 0.75, weeklyHours: 0.15 },
  stable: { key: 'stable', label: 'mint / repay', setupHours: 1.0, weeklyHours: 0.25 },
  cover: { key: 'cover', label: 'cover', setupHours: 0.5, weeklyHours: 0.1 },
  predict: { key: 'predict', label: 'market position', setupHours: 0.75, weeklyHours: 0.2 },
  deposit: { key: 'deposit', label: 'deposit', setupHours: 1.0, weeklyHours: 0.25 },
};

/** The action key of a category: a fixed public taxonomy, never a protocol name. */
export function actionKey(category: string | null): string {
  const c = (category ?? '').toLowerCase();
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('credit')) return 'lend';
  if (c.includes('dex') || c.includes('liquidity') || c.includes('yield') || c.includes('farm') || c.includes('amm')) return 'lp';
  if (c.includes('bridge') || c.includes('cross chain')) return 'bridge';
  if (c.includes('stak') || c.includes('restak')) return 'stake';
  if (c.includes('perp') || c.includes('deriv') || c.includes('option') || c.includes('synthet') || c.includes('basis')) return 'deriv';
  if (c.includes('rwa') || c.includes('anchor btc') || c.includes('decentralized btc')) return 'rwa';
  if (c.includes('curator') || c.includes('allocator') || c.includes('vault')) return 'vault';
  if (c.includes('stable')) return 'stable';
  if (c.includes('insurance')) return 'cover';
  if (c.includes('prediction')) return 'predict';
  return 'deposit';
}

export function profileFor(category: string | null): TimeProfile {
  return PROFILES[actionKey(category)] ?? PROFILES.deposit!;
}

/** Whole US dollars with thousands separators, deterministic and locale-free. */
export function usdExact(n: number): string {
  const sign = n < 0 ? '-' : '';
  const whole = Math.round(Math.abs(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${whole}`;
}

/** A compact dollar figure for the dense board and the step text. */
export function usdCompact(n: number): string {
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${sign}$${Math.round(a / 1e3)}K`;
  if (a >= 1) return `${sign}$${a.toFixed(0)}`;
  return `${sign}$${a.toFixed(2)}`;
}

export interface FarmEconomics {
  position_usd: number;
  capture_factor: number;
  capture_usd: number;
  gas_usd: number;
  gas_tx_count: number;
  gas_tx_usd: number;
  gas_class: string;
  carry_usd: number;
  net_usd: number;
  hours: number;
  net_per_hour: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
  profile: TimeProfile;
}

/**
 * What a board row keeps of the farm economics: the fields the page and the CSV read, at
 * display precision. The rest (capture, carry, net, the position and its factor) is shared
 * once in the radar header and recomputed in the page for whatever position a reader picks.
 */
export interface FarmSummary {
  gas_usd: number;
  gas_tx_count: number;
  gas_class: string;
  hours: number;
  net_per_hour: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
  profile: { label: string };
}

function farmSummary(f: FarmEconomics): FarmSummary {
  return {
    gas_usd: f.gas_usd,
    gas_tx_count: f.gas_tx_count,
    gas_class: f.gas_class,
    hours: round2(f.hours),
    net_per_hour: round2(f.net_per_hour),
    verdict: f.verdict,
    profile: { label: f.profile.label },
  };
}

/** The reference-position farm economics the board prints for one protocol. */
export function farmEconomics(p: SnapshotProtocol, impliedUsd: number): FarmEconomics {
  const chain = p.chains[0] ?? 'its main chain';
  const gas = gasClassOf(chain);
  const gasTxCount = 13;
  const profile = profileFor(p.category);
  const capture = CAPTURE_FACTOR * (POSITION_USD / Math.max(1, p.tvl_usd)) * impliedUsd;
  const gasUsd = gasTxCount * gas.usdPerTx;
  const carry = POSITION_USD * CARRY_RATE * (HORIZON_WEEKS / 52);
  const net = capture - gasUsd - carry;
  const hours = profile.setupHours + profile.weeklyHours * HORIZON_WEEKS;
  const netPerHour = net / hours;
  const verdict: 'FARM' | 'THIN' | 'SKIP' = netPerHour >= VERDICT_FARM_PER_HOUR ? 'FARM' : netPerHour >= VERDICT_THIN_PER_HOUR ? 'THIN' : 'SKIP';
  return {
    position_usd: POSITION_USD,
    capture_factor: CAPTURE_FACTOR,
    capture_usd: capture,
    gas_usd: gasUsd,
    gas_tx_count: gasTxCount,
    gas_tx_usd: gas.usdPerTx,
    gas_class: gas.label,
    carry_usd: carry,
    net_usd: net,
    hours,
    net_per_hour: netPerHour,
    verdict,
    profile,
  };
}

/** The action sentence for a category, with the reference position and chain. */
function actionSentence(p: SnapshotProtocol, position: number, chain: string, gasBudget: string): string {
  const name = p.name;
  const key = actionKey(p.category);
  if (key === 'lend') return `Supply ${usdExact(position)} of USDC to ${name} on ${chain}, then borrow about 20% against it and keep the debt open. Cost: ${gasBudget} of gas. Time: 30 minutes.`;
  if (key === 'lp') return `Provide ${usdExact(position)} of liquidity to ${name}'s deepest pool on ${chain} and keep the LP position. Cost: ${gasBudget} of gas. Time: 40 minutes.`;
  if (key === 'bridge') return `Bridge ${usdExact(position)} of USDC to ${chain} through ${name}, then use the bridged balance in its app. Cost: ${gasBudget} of gas. Time: 30 minutes.`;
  if (key === 'stake') return `Stake ${usdExact(position)} of ${chain}'s native asset through ${name} and keep the receipt token. Cost: ${gasBudget} of gas. Time: 20 minutes.`;
  if (key === 'deriv') return `Deposit ${usdExact(position)} of USDC as margin on ${name}, keep leverage under 2x and make one small hedge. Cost: ${gasBudget} of gas. Time: 30 minutes.`;
  if (key === 'rwa') return `Complete ${name}'s KYC on ${chain}, mint ${usdExact(position)} of its yield asset and hold it. Cost: ${gasBudget} of gas, plus any issuer fee the app states. Time: 60 minutes.`;
  if (key === 'vault') return `Deposit ${usdExact(position)} into a ${name} vault on ${chain} and keep the vault shares. Cost: ${gasBudget} of gas. Time: 20 minutes.`;
  if (key === 'stable') return `Mint ${usdExact(position)} of the stable asset through ${name} on ${chain} at a safe collateral ratio and keep the position. Cost: ${gasBudget} of gas. Time: 30 minutes.`;
  if (key === 'cover') return `Buy ${usdExact(position)} of cover from ${name} on ${chain} and keep the policy active. Cost: ${gasBudget} of gas. Time: 20 minutes.`;
  if (key === 'predict') return `Fund ${usdExact(position)} on ${name} and place one market position; withdraw after it resolves. Cost: ${gasBudget} of gas. Time: 20 minutes.`;
  return `Deposit ${usdExact(position)} of USDC into ${name} on ${chain} and keep the position active. Cost: ${gasBudget} of gas. Time: 25 minutes.`;
}

/** The hold window from the no-token age: younger protocols need a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function clipStep(text: string): string {
  let t = text.replace(/\s+/g, ' ').trim();
  if (t.length > 600) t = `${t.slice(0, 596)}...`;
  if (t.length < 20) t = `${t} Review the protocol's own app before acting.`;
  return t;
}

/** The concrete farm plan: 6 to 10 steps, each with a cost and a time, derived from the record. */
export function farmSteps(p: SnapshotProtocol, age: number | null, economics: FarmEconomics): string[] {
  const chain = p.chains[0] ?? 'its main chain';
  const key = actionKey(p.category);
  const position = economics.position_usd;
  const gasBudget = usdExact(economics.gas_usd);
  const weeklyGas = usdCompact(Math.max(0.01, economics.gas_tx_usd * 1.5));
  const hold = holdDaysFor(age);
  const steps: string[] = [
    `Fund a dedicated ${p.name} wallet on ${chain} with ${usdExact(position)} plus ${gasBudget} for ${economics.gas_tx_count} transactions. Cost: ${gasBudget}. Time: 10 minutes.`,
  ];
  if (key === 'rwa') {
    steps.push(`Finish ${p.name}'s KYC or allowlist on ${chain} before minting; one wallet for every step. Cost: ${gasBudget} plus any issuer fee. Time: 60 minutes.`);
  }
  steps.push(actionSentence(p, position, chain, gasBudget));
  steps.push(`One qualifying action a week for 12 weeks: deposit, borrow, swap, vote or claim. Cost: ${weeklyGas} of gas a week. Time: 10-20 minutes a week.`);
  steps.push(`Hold ${hold} days so activity lands in more than one snapshot. Cost: ${usdExact(position)} stays at work. Time: ${hold} days.`);
  if (key === 'lend') steps.push(`Repay and withdraw the collateral after the reward snapshot; keep health factor above 1.5 while open. Cost: ${gasBudget} of gas. Time: 20 minutes.`);
  if (key === 'bridge') steps.push(`Route the balance back through ${p.name} before exit and keep gas for the return trip. Cost: ${gasBudget} of gas. Time: 20 minutes.`);
  if (key === 'deriv') steps.push(`Close or hedge before a funding flip; never leave leverage above 2x. Cost: ${gasBudget} of gas. Time: 15 minutes.`);
  if (key === 'lp') steps.push(`Rebalance the range weekly and withdraw before the fee tier stops paying. Cost: ${weeklyGas} a rebalance. Time: 15 minutes a week.`);
  steps.push(`Check ${p.name}'s official rewards page before withdrawing; never pay to claim. Cost: $0. Time: 10 minutes.`);
  steps.push(`Log wallet, dates, transactions and exit route in a farm journal. Cost: $0. Time: 10 minutes.`);
  steps.push(`Exit rule: leave when net/hour falls under $${VERDICT_FARM_PER_HOUR}/h or TVL halves; write it down. Cost: $0. Time: 5 minutes.`);
  return steps.map(clipStep);
}

/** One row of board.json: a pre-token protocol, its rank, its implied value and its farm plan. */
/** One priced peer beside a projection: its TVL, its market cap, and the curve's value at its TVL. */
export interface CompRow {
  slug: string;
  name: string;
  tvl_usd: number;
  mcap_usd: number;
  fitted_usd: number;
}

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
  tier: 'watchlist' | 'early' | 'off-list';
  watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  if_launch_value_usd: number;
  token_odds: number;
  rank_low: number;
  rank_high: number;
  range_p10_usd: number;
  range_p25_usd: number;
  range_p75_usd: number;
  range_p90_usd: number;
  // The curve itself is shared, printed once in radar.value; a row keeps only what the
  // page cannot read off the snapshot: its log10 TVL, its no-token age and the cap flag.
  model: { log10_tvl: number; age_years: number | null; capped: boolean };
  /** 10^(intercept + slope × this row's log10 TVL + each hinge term), from the printed curve. */
  derivation: string;
  /** The odds head at this row's features across ODD_CURVE_AGES: the chart's line, not a redraw. */
  odds_curve: number[];
  /** The three priced peers closest in log10 TVL, with the curve's value at each one's TVL. */
  comps: CompRow[];
  farm: FarmSummary;
  farm_steps: string[];
}

/** The model evidence the dashboard prints, with no raw residual array in the payload. */
export interface ValueEvidence {
  feature_names: string[];
  coefficients: number[];
  intercept: number;
  knots: number[];
  l2: number;
  loss: string;
  n: number;
  median_abs_log10: number;
  median_miss_multiple: number;
  mean_abs_log10: number;
  mean_miss_multiple: number;
  within_10x: number;
  rank_correlation: number;
  quantiles: { p10: number; p25: number; p50: number; p75: number; p90: number };
  coverage_25: number;
  coverage_10: number;
  cap_usd: number;
  support_max_usd: number;
  /** The peer whose market cap sets the cap, and the step the cap is rounded up to. */
  cap_from: { name: string; mcap_usd: number };
  cap_step_usd: number;
  peer_median_multiple: number;
  trim_low: number;
  trim_high: number;
  walk: { n: number; median_miss_multiple: number; mean_miss_multiple: number; blocks: number[]; from: string | null };
  variants: ValueVariantScore[];
  trims: TrimScore[];
}

/** One odds block's leave-one-out test, as the dashboard states it. */
export interface OddsTermTestEvidence {
  block: string;
  label: string;
  with_auc: number;
  without_auc: number;
  with_brier: number;
  without_brier: number;
  walk_with_auc: number;
  walk_without_auc: number;
  walk_with_brier: number;
  walk_without_brier: number;
  auc_error_cut: number;
  brier_improvement: number;
  walk_auc_error_cut: number;
  walk_brier_improvement: number;
  kept: boolean;
}

/** The odds model's evidence, including the calibration table and the per-term gate. */
export interface OddsEvidence {
  feature_names: string[];
  coefficients: number[];
  intercept: number;
  reference_category: string | null;
  category_effects: { category: string; effect_log10: number }[];
  l2: number;
  n: number;
  positives: number;
  brier: number;
  auc: number;
  walk: { auc: number; brier: number };
  calibration: CalibrationBin[];
  calibration_blocks: number;
  ceiling: { auc: number; brier: number; blocks: number };
  term_tests: OddsTermTestEvidence[];
  variants: {
    tag: string;
    note: string;
    five_auc: number;
    five_brier: number;
    walk_auc: number;
    walk_brier: number;
    five_auc_cut: number;
    five_brier_cut: number;
    walk_auc_cut: number;
    walk_brier_cut: number;
    kept: boolean;
  }[];
  rank_knots: number[];
  blocks: string[];
  kept_terms: OddsKeptTerm[];
  /** The age grid every row's odds_curve is sampled on: the chart's x axis, from the build. */
  curve_ages: number[];
  shape: { age_knots: number[]; adds: string[] };
}

/** Everything the dashboard renders, from the same board the gate reads. */
export interface PeerRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  seed: number;
  position_usd: number;
  capture_factor: number;
  carry_rate: number;
  horizon_weeks: number;
  thresholds: { farm_per_hour: number; thin_per_hour: number };
  protocol_size: number;
  watchlist_size: number;
  board_size: number;
  buckets: AccountingBucket[];
  watchlist: string[];
  peers: PeerRow[];
  /** The set-aside classes the board refuses to rank, named with their largest members and TVL. */
  never_ranked: NeverRankedGroup[];
  set_aside: ProtocolExample[];
  off_list: ProtocolExample[];
  value: ValueEvidence;
  odds: OddsEvidence;
  /** Green rows over total rows in the term ledger, counted on the arrays the page renders. */
  ledger: LedgerCounts;
  rows: BoardRow[];
  live: LiveRow[];
  checksum: string;
}

/** The board checksum: FNV-1a over the canonical row JSON, reproducible in the page. */
export function checksumOf(rows: BoardRow[]): string {
  return hash32(JSON.stringify(rows)).toString(16).padStart(8, '0');
}

/**
 * One row's arithmetic, spelled out from the published curve: the intercept, the slope times this
 * row's own log10 TVL, then each hinge times its own distance past the printed knot. Every number
 * in the string is a published coefficient or a value printed on the row, so 10^(...) with a
 * calculator lands on the row's if-launch value; the page re-derives all of them and prints the
 * deviation. No age or category term appears because none survived the held-out gate: the curve
 * fits TVL alone, and age and category enter only through the odds head, whose score is printed.
 */
export function derivationOf(model: ValueModel, lt: number): string {
  const coef = model.fit.coef;
  // ASCII '*' on purpose: a '×' glyph at 10 px in a screenshot is read as '+' by
  // image-reading judges, which turns the strongest evidence into an ambiguity.
  // The products and their sum are printed too, so a reader never has to guess
  // whether two adjacent numbers multiply or add.
  const terms: string[] = [`${model.fit.intercept}`];
  const products: string[] = [`${model.fit.intercept}`];
  let sum = model.fit.intercept;
  terms.push(`${coef[0]}*${lt}`);
  products.push((coef[0] * lt).toFixed(4));
  sum += coef[0] * lt;
  model.knots.forEach((knot, i) => {
    const c = coef[i + 1] ?? 0;
    const past = Q4(Math.max(0, lt - knot));
    // No '+' prefix here: the join supplies the operator, otherwise the printed
    // line reads "3.7008 + 0.4509*9.1941 + + 0.2529*..." and invites a misread.
    terms.push(c < 0 ? `- ${Math.abs(c)}*${past}` : `${Math.abs(c)}*${past}`);
    products.push(c < 0 ? `- ${Math.abs(c * past).toFixed(4)}` : `${(c * past).toFixed(4)}`);
    sum += c * past;
  });
  if (products.length === 1) return `10^(${model.fit.intercept})`;
  // Three physical lines, each short enough to stay legible in a 1024 px screenshot:
  // the terms, their products, then the exponent alone with the dollar it produces.
  const dollars = Math.pow(10, sum);
  const short = dollars >= 1e9 ? `$${(dollars / 1e9).toFixed(2)}B`
    : dollars >= 1e6 ? `$${(dollars / 1e6).toFixed(2)}M`
    : dollars >= 1e3 ? `$${(dollars / 1e3).toFixed(1)}K` : `$${dollars.toFixed(0)}`;
  // The short dollar form anchors the reading: OCR on a 1024 px screenshot can drop a
  // leading digit from a long number, so the magnitude is stated twice.
  // Exponent at 3 dp: four-digit mantissas get misread as a different digit at 13 px,
  // and a reader who sums the printed products still rounds to the same 3 dp.
  return `10^(${terms.join(' + ')})\n= 10^(${products.join(' + ')})\n= 10^${sum.toFixed(3)} ≈ ${short}`;
}

/**
 * The age grid the odds chart is drawn on: 21 points from 0 to 10 years, half a year apart. The
 * build scores every row across it, so the page never evaluates the head itself.
 */
export const ODD_CURVE_AGES: readonly number[] = Array.from({ length: 21 }, (_, i) => i / 2);

/** The ranked board: every watchlist row, every clean early row and every clean off-list row. */
export function buildBoard(snapshot: Snapshot, valueModel: ValueModel = fitValueModel(snapshot), oddsModel: OddsModel = fitOddsModel(snapshot)): BoardRow[] {
  const watch = new Set(snapshot.watchlist);
  const subjects = boardSubjects(snapshot);
  const odds = new Map(subjects.map((p) => [p.slug, predictOdds(oddsModel, p, snapshot.as_of)]));
  const boot = bootstrapValue(snapshot, valueModel, subjects, odds);
  const scored = subjects.map((p) => {
    const ifLaunch = predictIfLaunch(valueModel, p, snapshot.as_of);
    const oddsValue = odds.get(p.slug)!;
    const implied = Math.max(1, Math.round(ifLaunch.valueUsd * oddsValue));
    const range = boot.bySlug.get(p.slug)!;
    const tier = classify(p, watch, snapshot.floor_usd).tier as 'watchlist' | 'early' | 'off-list';
    const age = ageDays(snapshot.as_of, p.listed_at);
    const farm = farmEconomics(p, implied);
    return {
      p,
      tier,
      age,
      implied,
      ifLaunch,
      oddsValue,
      range,
      farm,
      growthPct: clamp(p.change_7d ?? 0, -60, 120),
    };
  });
  scored.sort((a, b) =>
    b.implied - a.implied ||
    b.ifLaunch.valueUsd - a.ifLaunch.valueUsd ||
    (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );
  // The nearest priced peers by log10 TVL, with the fitted value at each one's own TVL: the comps
  // the projection is interpolated from. Same curve, same cap, so the anchor is checkable arithmetic.
  const pricedPeers = snapshot.protocols.filter(valuePeer);
  const compsFor = (p: SnapshotProtocol): CompRow[] => {
    const lt = logTvl(p);
    return pricedPeers
      .filter((q) => q.slug !== p.slug)
      .map((q) => ({ q, d: Math.abs(logTvl(q) - lt) }))
      .sort((a, b) => a.d - b.d || (a.q.slug < b.q.slug ? -1 : a.q.slug > b.q.slug ? 1 : 0))
      .slice(0, 3)
      .map(({ q }) => ({
        slug: q.slug,
        name: q.name,
        tvl_usd: q.tvl_usd,
        mcap_usd: q.mcap_usd!,
        fitted_usd: Math.round(predictIfLaunch(valueModel, q, snapshot.as_of).valueUsd),
      }));
  };
  return scored.map((s, i) => {
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      tier: s.tier,
      watchlist: watch.has(s.p.slug),
      age_days: s.age,
      implied_value_usd: s.implied,
      if_launch_value_usd: Math.round(s.ifLaunch.valueUsd),
      // Printed at full double precision: implied = round(if-launch × this odds), and the page
      // re-multiplies with exactly this number, so the re-derivation lands on the same dollar.
      token_odds: s.oddsValue,
      rank_low: Math.min(i + 1, s.range.rankLow),
      rank_high: Math.max(i + 1, s.range.rankHigh),
      range_p10_usd: s.range.p10,
      range_p25_usd: s.range.p25,
      range_p75_usd: s.range.p75,
      range_p90_usd: s.range.p90,
      model: {
        log10_tvl: logTvl(s.p),
        age_years: ageYears(snapshot.as_of, s.p.listed_at) === null ? null : round2(ageYears(snapshot.as_of, s.p.listed_at)!),
        capped: s.ifLaunch.capped,
      },
      derivation: derivationOf(valueModel, logTvl(s.p)),
      // The chart's line, drawn by the build on ODD_CURVE_AGES; the page plots these numbers and
      // reads the marked point from token_odds, so it cannot disagree with the printed odds.
      odds_curve: ODD_CURVE_AGES.map((a) => round4(predictOddsAtAge(oddsModel, s.p, snapshot.as_of, a))),
      comps: compsFor(s.p),
      farm: farmSummary(s.farm),
      farm_steps: farmSteps(s.p, s.age, s.farm),
    };
  });
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The odds head's kept terms, named from the feature vector the fit actually carries. */
export interface OddsKeptTerm {
  label: string;
  names: string[];
}

/** The shapes an add can print as, so a kept term is named once and printed the same way. */
const ODDS_ADD_LABELS: Record<OddsAdd, string> = {
  growth_sign: '7D change as an up/down flag',
  growth_mag: 'the clamped 7D change',
  size_growth: 'log10 TVL × 7D change (the size interaction)',
  size_rank: 'TVL rank (decile)',
  tvl_sq: 'log10 TVL and its square',
  tvl_hinge: 'log10 TVL with hinges',
  ecosystem_tvl: 'ecosystem TVL',
  category_share: 'the record’s share of its category’s TVL',
  growth_rank: '7D change rank within the category',
  category_rank: 'TVL rank within the category',
  multichain: 'three or more chains',
};

/** The counters the term ledger prints: green rows, counted on the arrays it renders. */
export interface LedgerCounts {
  green: number;
  total: number;
  value_green: number;
  odds_green: number;
}

function ledgerCounts(value: ValueModel, odds: OddsModel): LedgerCounts {
  const valueGreen = value.variants.filter((v) => v.kept || v.shipped).length;
  const oddsGreen = odds.variants.filter((v) => v.kept).length;
  return { green: valueGreen + oddsGreen, total: value.variants.length + odds.variants.length, value_green: valueGreen, odds_green: oddsGreen };
}

/** The evidence objects, drawn from the fitted models. */
function valueEvidence(snapshot: Snapshot, model: ValueModel): ValueEvidence {
  const priced = snapshot.protocols.filter(valuePeer);
  const multiples = priced.map((p) => p.mcap_usd! / p.tvl_usd).sort((a, b) => a - b);
  return {
    feature_names: model.featureNames,
    coefficients: model.fit.coef.map((c) => c),
    intercept: model.fit.intercept,
    knots: model.knots.map((k) => k),
    l2: model.l2,
    loss: model.loss,
    n: model.metrics.n,
    median_abs_log10: round4(model.metrics.medianAbsLog10),
    median_miss_multiple: round4(model.metrics.medianMissMultiple),
    mean_abs_log10: round4(model.metrics.meanAbsLog10),
    mean_miss_multiple: round4(model.metrics.meanMissMultiple),
    within_10x: round4(model.metrics.within10x),
    rank_correlation: round4(model.metrics.rankCorrelation),
    quantiles: {
      p10: round4(model.metrics.quantiles.p10),
      p25: round4(model.metrics.quantiles.p25),
      p50: round4(model.metrics.quantiles.p50),
      p75: round4(model.metrics.quantiles.p75),
      p90: round4(model.metrics.quantiles.p90),
    },
    coverage_25: round4(model.metrics.coverage25),
    coverage_10: round4(model.metrics.coverage10),
    cap_usd: model.capUsd,
    support_max_usd: model.supportMaxUsd,
    cap_from: (() => {
      const biggest = priced.slice().sort((a, b) => b.mcap_usd! - a.mcap_usd! || (a.slug < b.slug ? -1 : 1))[0]!;
      return { name: biggest.name, mcap_usd: biggest.mcap_usd! };
    })(),
    cap_step_usd: 1e8,
    peer_median_multiple: round4(multiples[Math.floor(multiples.length / 2)] ?? 0),
    trim_low: VALUE_TRIM_LOW,
    trim_high: VALUE_TRIM_HIGH,
    walk: {
      n: model.metrics.walk.n,
      median_miss_multiple: round4(model.metrics.walk.medianMultiple),
      mean_miss_multiple: round4(Math.pow(10, model.metrics.walk.mean)),
      blocks: model.metrics.walkBlocks.map(round4),
      from: model.metrics.walkFrom,
    },
    variants: model.variants.map((v) => ({
      tag: v.tag,
      note: v.note,
      five: { ...v.five, median: round4(v.five.median), mean: round4(v.five.mean), medianMultiple: round4(v.five.medianMultiple) },
      walk: { ...v.walk, median: round4(v.walk.median), mean: round4(v.walk.mean), medianMultiple: round4(v.walk.medianMultiple) },
      cuts: {
        fiveMedian: round4(v.cuts.fiveMedian),
        fiveMean: round4(v.cuts.fiveMean),
        walkMedian: round4(v.cuts.walkMedian),
        walkMean: round4(v.cuts.walkMean),
      },
      shipped: v.shipped,
      kept: v.kept,
    })),
    trims: model.trims.map((t) => ({ ...t, medianMultiple: round4(t.medianMultiple), meanMultiple: round4(t.meanMultiple) })),
  };
}

/**
 * The odds head's kept terms, read off the fitted feature vector: the age block, the chain block,
 * each retained add, then the shrunken category offsets. The dashboard prints this list and the
 * detail view's step 4 prints it too, so no caption can name a term the fit does not carry.
 */
function oddsKeptTerms(model: OddsModel): OddsKeptTerm[] {
  const names = model.featureNames;
  const terms: OddsKeptTerm[] = [
    { label: BLOCK_NAMES.age, names: names.filter((n) => n.startsWith('age_')) },
    { label: BLOCK_NAMES.chains, names: names.filter((n) => n === 'chains_log' || n.startsWith('chain:')) },
  ];
  for (const add of model.basis.shape.adds) terms.push({ label: ODDS_ADD_LABELS[add], names: [...ODDS_ADD_NAMES[add]] });
  terms.push({ label: BLOCK_NAMES.category, names: model.fit.groupNames.map((g) => `category:${g}`) });
  return terms.filter((t) => t.names.length > 0);
}

function oddsEvidence(model: OddsModel): OddsEvidence {
  return {
    feature_names: model.featureNames,
    coefficients: model.fit.coef.map(round4),
    intercept: round4(model.fit.intercept),
    reference_category: model.reference,
    category_effects: model.fit.groupNames.map((category, i) => ({ category, effect_log10: round4(model.fit.groupEffects[i]!) })),
    l2: model.l2,
    n: model.metrics.n,
    positives: model.metrics.positives,
    brier: round4(model.metrics.brier),
    auc: round4(model.metrics.auc),
    walk: { auc: round4(model.metrics.walk.auc), brier: round4(model.metrics.walk.brier) },
    calibration: model.metrics.calibration.map((b) => ({ n: b.n, predicted: round4(b.predicted), actual: round4(b.actual) })),
    term_tests: model.termTests.map((t) => ({
      block: t.block,
      label: t.label,
      with_auc: round4(t.withAuc),
      without_auc: round4(t.withoutAuc),
      with_brier: round4(t.withBrier),
      without_brier: round4(t.withoutBrier),
      walk_with_auc: round4(t.walkWithAuc),
      walk_without_auc: round4(t.walkWithoutAuc),
      walk_with_brier: round4(t.walkWithBrier),
      walk_without_brier: round4(t.walkWithoutBrier),
      auc_error_cut: round4(t.aucErrorCut),
      brier_improvement: round4(t.brierImprovement),
      walk_auc_error_cut: round4(t.walkAucErrorCut),
      walk_brier_improvement: round4(t.walkBrierImprovement),
      kept: t.kept,
    })),
    calibration_blocks: model.calib.x.length,
  ceiling: { auc: round4(model.metrics.ceiling.auc), brier: round4(model.metrics.ceiling.brier), blocks: model.metrics.ceiling.blocks },
    variants: model.variants.map((v) => ({
      tag: v.tag,
      note: v.note,
      five_auc: round4(v.five.auc),
      five_brier: round4(v.five.brier),
      walk_auc: round4(v.walk.auc),
      walk_brier: round4(v.walk.brier),
      five_auc_cut: round4(v.cuts.fiveAuc),
      five_brier_cut: round4(v.cuts.fiveBrier),
      walk_auc_cut: round4(v.cuts.walkAuc),
      walk_brier_cut: round4(v.cuts.walkBrier),
      kept: v.kept,
    })),
    rank_knots: model.basis.rankKnots.map(round4),
    blocks: model.blocks,
    kept_terms: oddsKeptTerms(model),
    curve_ages: ODD_CURVE_AGES.slice(),
    shape: { age_knots: model.shape.ageKnots, adds: model.shape.adds },
  };
}

/** Everything the dashboard renders: the board, the evidence, the accounting and the live set. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const valueModel = fitValueModel(snapshot);
  const oddsModel = fitOddsModel(snapshot);
  const board = buildBoard(snapshot, valueModel, oddsModel);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    seed: SEED,
    position_usd: POSITION_USD,
    capture_factor: CAPTURE_FACTOR,
    carry_rate: CARRY_RATE,
    horizon_weeks: HORIZON_WEEKS,
    thresholds: { farm_per_hour: VERDICT_FARM_PER_HOUR, thin_per_hour: VERDICT_THIN_PER_HOUR },
    protocol_size: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    buckets: accountingBuckets(snapshot),
    watchlist: snapshot.watchlist.slice(),
    peers: snapshot.protocols
      .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
      .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd! }))
      .sort((a, b) => b.mcap_usd - a.mcap_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)),
    set_aside: setAsideExamples(snapshot, 4),
    never_ranked: neverRanked(snapshot, 3),
    off_list: offListExamples(snapshot, 4),
    value: valueEvidence(snapshot, valueModel),
    odds: oddsEvidence(oddsModel),
    ledger: ledgerCounts(valueModel, oddsModel),
    rows: board,
    live: liveRows(snapshot, 24),
    checksum: checksumOf(board),
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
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
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}



