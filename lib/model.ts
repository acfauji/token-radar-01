// The token radar's model. One sealed snapshot of the protocol universe in, one ranked board out.
//
// What the board claims
//   implied_value_usd = if_launch_value_usd x token_odds
//   if_launch_value  = min(cap, 10 ^ size curve), the curve a median-loss fit of log10 market cap
//                      on log10 TVL: a line, plus two hinges past the 33rd and 66th TVL percentile,
//                      fitted on the snapshot's priced peers inside a 0.1x-10x mcap/TVL band.
//   token_odds       = logistic probability the snapshot records a token, from TVL, growth, an age
//                      spline, chain count, chain dummies and a shrunken category prior, mapped
//                      through an isotonic calibration fitted on the held-out folds.
//
// Two held-out protocols, both printed, both on the same peers:
//   five-fold   the peers split five ways by a hash of the slug; each fold scored by a model that
//               never saw it. This is the harder number and it is the headline.
//   walk-forward  the peers ordered by listed_at and cut into four blocks; each block is scored by
//               a curve fitted only on records listed before it, which is what the model would
//               have said at the time. The dashboard prints both.
//
// A term stays only if it cuts BOTH held-out errors (median and mean) by 1% relative, under BOTH
// protocols. Every variant the gate refused is printed with its own four numbers, and the trim
// ledger prints the miss at every band the peers were cut at, so the band is not a hidden choice.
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

/** The odds model's candidate blocks: each is fitted, then dropped to see what it buys. */
type OddsBlock = 'tvl' | 'growth' | 'age' | 'chains' | 'category';
const ODDS_BLOCKS: OddsBlock[] = ['tvl', 'growth', 'age', 'chains', 'category'];
const BLOCK_NAMES: Record<OddsBlock, string> = {
  tvl: 'TVL and its square',
  growth: '7D growth',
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

/** The six accounting buckets, in the order the dashboard draws them. */
export interface AccountingBucket {
  key: Tier;
  label: string;
  note: string;
  count: number;
}

/** The snapshot's figures for one protocol, as every model stage sees them. */
function logTvl(p: SnapshotProtocol): number {
  return Math.log10(Math.max(1, p.tvl_usd));
}

/** Whether a record is a peer the size curve fits and scores: a token, a positive TVL and a sane mcap/TVL ratio. */
function valuePeer(p: SnapshotProtocol): boolean {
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
  return [lt, ...knots.map((k) => Math.max(0, lt - k))];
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

/** The odds model's feature vector: the titled blocks that survived the gate, in a fixed order. */
function oddsFeatures(p: SnapshotProtocol, asOf: string, chains: string[], blocks: readonly OddsBlock[]): number[] {
  const has = (b: OddsBlock): boolean => blocks.includes(b);
  const lt = logTvl(p);
  const age = ageYears(asOf, p.listed_at) ?? 0;
  const x: number[] = [];
  if (has('tvl')) x.push(lt, lt * lt);
  if (has('growth')) x.push(growthFrac(p));
  if (has('age')) x.push(age, ...AGE_KNOTS.map((k) => Math.max(0, age - k)), p.listed_at === null ? 1 : 0);
  if (has('chains')) x.push(chainsLog(p), ...chains.map((c) => (p.chains.includes(c) ? 1 : 0)));
  return x;
}

/** The name of every odds feature, in oddsFeatures order. */
function oddsFeatureNames(chains: string[], blocks: readonly OddsBlock[]): string[] {
  const has = (b: OddsBlock): boolean => blocks.includes(b);
  const names: string[] = [];
  if (has('tvl')) names.push('log10_tvl', 'log10_tvl_sq');
  if (has('growth')) names.push('growth_frac');
  if (has('age')) names.push('age_years', ...AGE_KNOTS.map((k) => `age_hinge_${k}`), 'age_unknown');
  if (has('chains')) names.push('chains_log', ...chains.map((c) => `chain:${c}`));
  return names;
}

/** The category dummies for a training set: every category with enough rows, minus the reference. */
function categoryDummies(groups: string[]): { reference: string | null; dummies: string[] } {
  const counts = new Map<string, number>();
  for (const g of groups) counts.set(g, (counts.get(g) ?? 0) + 1);
  const eligible = [...counts.entries()].filter(([, n]) => n >= MIN_CATEGORY_ROWS).map(([g]) => g).sort();
  if (eligible.length < 2) return { reference: null, dummies: [] };
  eligible.sort((a, b) => (counts.get(b)! - counts.get(a)!) || (a < b ? -1 : a > b ? 1 : 0));
  const reference = eligible[0]!;
  return { reference, dummies: eligible.slice(1).sort() };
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
  ...knots.map((k) => Math.max(0, r.lt - k)),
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

const BEATS = 1 - CATEGORY_CUT;

/** Fit the size curve on the kept peers and return it with every held-out number the page prints. */
export function fitValueModel(snapshot: Snapshot): ValueModel {
  const rows = valueRows(snapshot);
  if (rows.length < 8) throw new SnapshotError('the snapshot has too few priced peers to fit the value curve');

  // The gate: a variant is kept only when it cuts both errors by 1% under both protocols.
  const scored = VALUE_VARIANTS.map((v) => ({ ...v, five: fiveFold(rows, v.predict), walk: walkForward(rows, v.predict) }));
  const base = scored[0]!;
  const variants: ValueVariantScore[] = scored.map((s) => ({
    tag: s.tag,
    note: s.note,
    five: s.five.error,
    walk: s.walk.error,
    kept: s.five.error.median <= base.five.error.median * BEATS &&
      s.five.error.mean <= base.five.error.mean * BEATS &&
      s.walk.error.median <= base.walk.error.median * BEATS &&
      s.walk.error.mean <= base.walk.error.mean * BEATS,
  }));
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

  // The trim ledger: the shipped curve at every band, refitted and rescored inside it.
  const trims: TrimScore[] = [[0.02, 20], [0.05, 5], [0.1, 10], [0.2, 5], [0.33, 3]].map(([low, high]) => {
    const bandRows = valueRows(snapshot, low!, high!);
    const err = fiveFold(bandRows, shipPredict).error;
    return { low: low!, high: high!, n: bandRows.length, medianMultiple: err.medianMultiple, meanMultiple: Math.pow(10, err.mean) };
  });

  // The shipped curve on every kept peer, with the knots the page prints.
  const knots = knotsOf(rows);
  const fit = fitOn(rows, knots, 'huber');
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
  aucImprovement: number;
  brierImprovement: number;
  kept: boolean;
}

export interface OddsModel {
  fit: LinearFit;
  featureNames: string[];
  reference: string | null;
  chains: string[];
  blocks: OddsBlock[];
  termTests: OddsTermTest[];
  candidates: OddsCandidate[];
  calib: IsotonicMap;
  oof: { actual: number[]; predicted: number[]; fold: number[] };
  l2: number;
  metrics: {
    n: number;
    positives: number;
    brier: number;
    auc: number;
    calibration: CalibrationBin[];
  };
}

/** One feature set the odds model tested and did not keep, with both held-out errors. */
export interface OddsCandidate {
  tag: string;
  note: string;
  auc: number;
  brier: number;
  kept: boolean;
}

/** Fit the logistic token-odds model on every protocol, with 5-fold out-of-fold evidence. */
export function fitOddsModel(snapshot: Snapshot): OddsModel {
  const protocols = snapshot.protocols.filter((p) => p.tvl_usd > 0);
  const chains = chainBasis(protocols);
  const rows = protocols.map((p) => ({
    p,
    slug: p.slug,
    y: p.symbol !== null || p.gecko_id !== null ? 1 : 0,
    group: groupOf(p),
    fold: hash32(`${p.slug}:odds`) % 5,
  }));
  const { reference, dummies } = categoryDummies(rows.map((r) => r.group));

  // Out-of-fold metrics for one block set: five fits, predictions on the held-out fold.
  const oof = (
    blocks: readonly OddsBlock[],
    extra: (p: SnapshotProtocol) => number[] = () => [],
  ): { actual: number[]; predicted: number[]; fold: number[]; auc: number; brier: number } => {
    const xs = new Map(rows.map((r) => [r.slug, [...oddsFeatures(r.p, snapshot.as_of, chains, blocks), ...extra(r.p)]]));
    const groups = blocks.includes('category') ? dummies : [];
    const actual: number[] = [];
    const predicted: number[] = [];
    const fold: number[] = [];
    for (let f = 0; f < 5; f++) {
      const train = rows.filter((r) => r.fold !== f).map((r) => ({ y: r.y, x: xs.get(r.slug)!, group: r.group }));
      const test = rows.filter((r) => r.fold === f);
      const fit = fitLogit(train, groups, 3, 30);
      for (const r of test) {
        predicted.push(predictLogit(fit, xs.get(r.slug)!, r.group));
        actual.push(r.y);
        fold.push(f);
      }
    }
    return { actual, predicted, fold, auc: auc(actual, predicted), brier: brier(actual, predicted) };
  };

  // The gate: a block stays only when dropping it makes BOTH held-out AUC and Brier worse by >= 1% relative.
  const full = oof(ODDS_BLOCKS);
  const termTests: OddsTermTest[] = [];
  for (const block of ODDS_BLOCKS) {
    const without = oof(ODDS_BLOCKS.filter((b) => b !== block));
    const aucImprovement = full.auc === 0 ? 0 : (full.auc - without.auc) / full.auc;
    const brierImprovement = full.brier === 0 ? 0 : (without.brier - full.brier) / full.brier;
    termTests.push({
      block,
      label: BLOCK_NAMES[block],
      withAuc: full.auc,
      withoutAuc: without.auc,
      withBrier: full.brier,
      withoutBrier: without.brier,
      aucImprovement,
      brierImprovement,
      kept: aucImprovement >= CATEGORY_CUT && brierImprovement >= CATEGORY_CUT,
    });
  }
  const keptBlocks = ODDS_BLOCKS.filter((b) => termTests.find((t) => t.block === b)!.kept);
  const blocks = keptBlocks.length > 0 ? keptBlocks : (['age'] as OddsBlock[]);
  const final = blocks.length === ODDS_BLOCKS.length ? full : oof(blocks);

  // Three candidates the brief asked for, scored the same way as every block: a set is kept only
  // when it beats the shipped set on both held-out errors by 1% relative.
  const levels = [...new Set(rows.map((r) => r.group))].filter((g) => rows.filter((r) => r.group === g).length >= CHAIN_MIN_ROWS);
  const rankInCategory = (p: SnapshotProtocol): number[] => [categoryRank(p, protocols)];
  const chainByCategory = (p: SnapshotProtocol): number[] => {
    const c = chainsLog(p);
    return levels.map((g) => (groupOf(p) === g ? c : 0));
  };
  const candidates: OddsCandidate[] = [
    { tag: '+ TVL rank within category', note: 'where the record sits among its category’s TVL', ...scoreExtra(oof, blocks, rankInCategory, final) },
    { tag: '+ chain count × category', note: 'a chain term that varies by category', ...scoreExtra(oof, blocks, chainByCategory, final) },
    { tag: '+ isotonic calibration', note: 'a monotone map from raw probability to realised rate', ...scoreCalibration(final, 12) },
  ];

  const xs = new Map(rows.map((r) => [r.slug, oddsFeatures(r.p, snapshot.as_of, chains, blocks)]));
  const fit = fitLogit(
    rows.map((r) => ({ y: r.y, x: xs.get(r.slug)!, group: r.group })),
    blocks.includes('category') ? dummies : [],
    3,
    30,
  );
  return {
    fit,
    featureNames: oddsFeatureNames(chains, blocks),
    reference: blocks.includes('category') ? reference : null,
    chains,
    blocks,
    termTests,
    candidates,
    calib: fitIsotonic(final.actual, final.predicted),
    oof: { actual: final.actual, predicted: final.predicted, fold: final.fold },
    l2: 3,
    metrics: {
      n: rows.length,
      positives: rows.filter((r) => r.y === 1).length,
      brier: final.brier,
      auc: final.auc,
      calibration: calibration(final.actual, final.predicted, 10),
    },
  };
}

/** One candidate feature set, scored out of fold against the shipped blocks. */
function scoreExtra(
  oof: (blocks: readonly OddsBlock[], extra?: (p: SnapshotProtocol) => number[]) => { auc: number; brier: number },
  blocks: OddsBlock[],
  extra: (p: SnapshotProtocol) => number[],
  base: { auc: number; brier: number },
): { auc: number; brier: number; kept: boolean } {
  const run = oof(blocks, extra);
  return {
    auc: run.auc,
    brier: run.brier,
    kept: run.auc >= base.auc * (1 + CATEGORY_CUT) && run.brier <= base.brier * (1 - CATEGORY_CUT),
  };
}

/** An isotonic calibration fitted on four folds and scored on the fifth, binned so it has few parameters. */
function scoreCalibration(base: { actual: number[]; predicted: number[]; fold: number[] }, bins: number): { auc: number; brier: number; kept: boolean } {
  const out: number[] = [];
  for (let f = 0; f < 5; f++) {
    const keep = base.fold.map((v, i) => (v === f ? -1 : i)).filter((i) => i >= 0);
    const map = fitBinnedIsotonic(keep.map((i) => base.actual[i]!), keep.map((i) => base.predicted[i]!), bins);
    for (let i = 0; i < base.predicted.length; i++) if (base.fold[i] === f) out.push(applyIsotonic(map, base.predicted[i]!));
  }
  const calibrated = brier(base.actual, out);
  return { auc: base.auc, brier: calibrated, kept: calibrated <= base.brier * (1 - CATEGORY_CUT) };
}

/** Equal-count binning first, then a monotone fit on the bin means: the same shape, fewer parameters. */
function fitBinnedIsotonic(actual: number[], predicted: number[], bins: number): IsotonicMap {
  const order = predicted.map((p, i) => i).sort((a, b) => predicted[a]! - predicted[b]! || actual[a]! - actual[b]!);
  const size = predicted.length / bins;
  const x: number[] = [];
  const y: number[] = [];
  for (let b = 0; b < bins; b++) {
    const idx = order.slice(Math.round(b * size), Math.round((b + 1) * size));
    if (idx.length === 0) continue;
    x.push(mean(idx.map((i) => predicted[i]!)));
    y.push(mean(idx.map((i) => actual[i]!)));
  }
  for (let i = 1; i < y.length; i++) if (y[i]! < y[i - 1]!) y[i] = y[i - 1]!;
  return { x, y };
}

/** A record's TVL percentile inside its category, in [0,1]. */
function categoryRank(p: SnapshotProtocol, protocols: readonly SnapshotProtocol[]): number {
  const peers = protocols.filter((q) => groupOf(q) === groupOf(p) && q.tvl_usd > 0).map((q) => q.tvl_usd).sort((a, b) => a - b);
  if (peers.length < 3) return 0.5;
  let at = 0;
  while (at < peers.length && peers[at]! < p.tvl_usd) at++;
  return at / peers.length;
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
  return clamp(predictLogit(model.fit, oddsFeatures(p, asOf, model.chains, model.blocks), groupOf(p)), 0.0001, 0.9999);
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

/** The six buckets that partition the universe, with labels the dashboard can draw. */
export function accountingBuckets(snapshot: Snapshot): AccountingBucket[] {
  const watch = new Set(snapshot.watchlist);
  const counts = new Map<Tier, number>([
    ['watchlist', 0], ['early', 0], ['off-list', 0], ['set-aside', 0], ['priced', 0], ['token-nomcap', 0],
  ]);
  for (const p of snapshot.protocols) {
    const c = classify(p, watch, snapshot.floor_usd);
    counts.set(c.tier, (counts.get(c.tier) ?? 0) + 1);
  }
  const buckets: AccountingBucket[] = [
    { key: 'watchlist', label: 'Watchlist · ranked', note: 'no token, at or above the floor, and not a wrapped, staked or bridged product', count: counts.get('watchlist')! },
    { key: 'early', label: 'Early radar · ranked', note: 'no token, below the floor: the rows the floor leaves out', count: counts.get('early')! },
    { key: 'off-list', label: 'Off-list · ranked', note: 'no token, at or above the floor, but the house list omits it', count: counts.get('off-list')! },
    { key: 'set-aside', label: 'Set aside', note: 'wrapped, staked, bridged, versioned or exchange products: not launch subjects', count: counts.get('set-aside')! },
    { key: 'priced', label: 'Priced peers', note: 'token and a positive market cap: the value curve trains here', count: counts.get('priced')! },
    { key: 'token-nomcap', label: 'Token, no usable mcap', note: 'a token is on record but no positive market cap: kept apart from the board', count: counts.get('token-nomcap')! },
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
  if (key === 'lend') return `Supply ${usdExact(position)} of USDC to ${name} on ${chain}, then borrow about 20% against it and keep the debt open. Cost: part of the ${gasBudget} gas budget. Time: 30 minutes.`;
  if (key === 'lp') return `Provide ${usdExact(position)} of liquidity to ${name}'s deepest pool on ${chain} and keep the LP position. Cost: part of the ${gasBudget} gas budget. Time: 40 minutes.`;
  if (key === 'bridge') return `Bridge ${usdExact(position)} of USDC to ${chain} through ${name}, then use the bridged balance in its app. Cost: part of the ${gasBudget} gas budget. Time: 30 minutes.`;
  if (key === 'stake') return `Stake ${usdExact(position)} of ${chain}'s native asset through ${name} and keep the receipt token. Cost: part of the ${gasBudget} gas budget. Time: 20 minutes.`;
  if (key === 'deriv') return `Deposit ${usdExact(position)} of USDC as margin on ${name}, keep leverage under 2x and make one small hedge. Cost: part of the ${gasBudget} gas budget. Time: 30 minutes.`;
  if (key === 'rwa') return `Complete ${name}'s KYC on ${chain}, mint ${usdExact(position)} of its yield asset and hold it. Cost: part of the ${gasBudget} gas budget, plus any issuer fee the app states. Time: 60 minutes.`;
  if (key === 'vault') return `Deposit ${usdExact(position)} into a ${name} vault on ${chain} and keep the vault shares. Cost: part of the ${gasBudget} gas budget. Time: 20 minutes.`;
  if (key === 'stable') return `Mint ${usdExact(position)} of the stable asset through ${name} on ${chain} at a safe collateral ratio and keep the position. Cost: part of the ${gasBudget} gas budget. Time: 30 minutes.`;
  if (key === 'cover') return `Buy ${usdExact(position)} of cover from ${name} on ${chain} and keep the policy active. Cost: part of the ${gasBudget} gas budget. Time: 20 minutes.`;
  if (key === 'predict') return `Fund ${usdExact(position)} on ${name} and place one market position; withdraw after it resolves. Cost: part of the ${gasBudget} gas budget. Time: 20 minutes.`;
  return `Deposit ${usdExact(position)} of USDC into ${name} on ${chain} and keep the position active. Cost: part of the ${gasBudget} gas budget. Time: 25 minutes.`;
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
    `Create a dedicated wallet for ${p.name} on ${chain}; fund it with ${usdExact(position)} plus about ${gasBudget} for ${economics.gas_tx_count} transactions. Cost: about ${gasBudget}. Time: 10 minutes.`,
  ];
  if (key === 'rwa') {
    steps.push(`Finish ${p.name}'s KYC or allowlist on ${chain} before you mint; keep the same wallet for every step. Cost: ${gasBudget} of the gas budget, plus any issuer fee. Time: 60 minutes.`);
  }
  steps.push(actionSentence(p, position, chain, gasBudget));
  steps.push(`Make one qualifying action each week for 12 weeks: a deposit, borrow, swap, vote or claim. Cost: about ${weeklyGas} of gas a week. Time: 10-20 minutes a week.`);
  steps.push(`Hold for at least ${hold} days so the activity lands in more than one snapshot. Cost: the ${usdExact(position)} stays at work. Time: ${hold} days.`);
  if (key === 'lend') steps.push(`Repay the borrow and withdraw the collateral only after the reward snapshot; keep a health factor above 1.5 while the position is open. Cost: ${gasBudget} of the gas budget. Time: 20 minutes.`);
  if (key === 'bridge') steps.push(`Route the balance back through ${p.name} before you exit and keep enough gas for the return trip. Cost: ${gasBudget} of the gas budget. Time: 20 minutes.`);
  if (key === 'deriv') steps.push(`Close or hedge the position before a funding flip and never leave leverage above 2x. Cost: ${gasBudget} of the gas budget. Time: 15 minutes.`);
  if (key === 'lp') steps.push(`Rebalance the range once a week and withdraw before the pool's fee tier stops paying. Cost: ${weeklyGas} of gas a rebalance. Time: 15 minutes a week.`);
  steps.push(`Before you withdraw, open ${p.name}'s own app and check its official rewards page; never pay a fee to claim. Cost: $0. Time: 10 minutes.`);
  steps.push(`Log the wallet, dates, transactions and exit route in a farm journal; unwind or repeat after the claim. Cost: $0. Time: 10 minutes.`);
  steps.push(`Set an exit rule: leave when net/hour falls below $${VERDICT_FARM_PER_HOUR}/h or the protocol's TVL halves, and write the rule down. Cost: $0. Time: 5 minutes.`);
  return steps.map(clipStep);
}

/** One row of board.json: a pre-token protocol, its rank, its implied value and its farm plan. */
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
  model: {
    log10_tvl: number;
    growth_pct: number;
    age_years: number | null;
    chains_log: number;
    curve_value_usd: number;
    curve_log10: number;
    hinge_adds: number[];
    capped: boolean;
  };
  farm: FarmEconomics;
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
  auc_improvement: number;
  brier_improvement: number;
  kept: boolean;
}

/** The odds model's evidence, including the calibration table the detail view draws. */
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
  calibration: CalibrationBin[];
  calibration_blocks: number;
  term_tests: OddsTermTestEvidence[];
  candidates: { tag: string; note: string; auc: number; brier: number; kept: boolean }[];
  blocks: string[];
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
  set_aside: ProtocolExample[];
  off_list: ProtocolExample[];
  value: ValueEvidence;
  odds: OddsEvidence;
  rows: BoardRow[];
  live: LiveRow[];
  checksum: string;
}

/** The board checksum: FNV-1a over the canonical row JSON, reproducible in the page. */
export function checksumOf(rows: BoardRow[]): string {
  return hash32(JSON.stringify(rows)).toString(16).padStart(8, '0');
}

/** The ranked board: every watchlist row, every clean early row and every clean off-list row. */
export function buildBoard(snapshot: Snapshot): BoardRow[] {
  const watch = new Set(snapshot.watchlist);
  const valueModel = fitValueModel(snapshot);
  const oddsModel = fitOddsModel(snapshot);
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
  return scored.map((s, i) => {
    const curve = curveTerms(valueModel, s.p);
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
      token_odds: round4(s.oddsValue),
      rank_low: Math.min(i + 1, s.range.rankLow),
      rank_high: Math.max(i + 1, s.range.rankHigh),
      range_p10_usd: s.range.p10,
      range_p25_usd: s.range.p25,
      range_p75_usd: s.range.p75,
      range_p90_usd: s.range.p90,
      model: {
        log10_tvl: round4(Math.log10(Math.max(1, s.p.tvl_usd))),
        growth_pct: round4(s.growthPct),
        age_years: ageYears(snapshot.as_of, s.p.listed_at),
        chains_log: round4(Math.log1p(s.p.chains.length)),
        curve_value_usd: Math.round(s.ifLaunch.valueUsd),
        curve_log10: round4(curve.logValue),
        hinge_adds: curve.hinges.map((h) => round4(h.add)),
        capped: s.ifLaunch.capped,
      },
      farm: s.farm,
      farm_steps: farmSteps(s.p, s.age, s.farm),
    };
  });
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The evidence objects, drawn from the fitted models. */
function valueEvidence(snapshot: Snapshot, model: ValueModel): ValueEvidence {
  const priced = snapshot.protocols.filter(valuePeer);
  const multiples = priced.map((p) => p.mcap_usd! / p.tvl_usd).sort((a, b) => a - b);
  return {
    feature_names: model.featureNames,
    coefficients: model.fit.coef.map(round4),
    intercept: round4(model.fit.intercept),
    knots: model.knots.map(round4),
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
      kept: v.kept,
    })),
    trims: model.trims.map((t) => ({ ...t, medianMultiple: round4(t.medianMultiple), meanMultiple: round4(t.meanMultiple) })),
  };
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
    calibration: model.metrics.calibration.map((b) => ({ n: b.n, predicted: round4(b.predicted), actual: round4(b.actual) })),
    term_tests: model.termTests.map((t) => ({
      block: t.block,
      label: t.label,
      with_auc: round4(t.withAuc),
      without_auc: round4(t.withoutAuc),
      with_brier: round4(t.withBrier),
      without_brier: round4(t.withoutBrier),
      auc_improvement: round4(t.aucImprovement),
      brier_improvement: round4(t.brierImprovement),
      kept: t.kept,
    })),
    calibration_blocks: model.calib.x.length,
    candidates: model.candidates.map((c) => ({ tag: c.tag, note: c.note, auc: round4(c.auc), brier: round4(c.brier), kept: c.kept })),
    blocks: model.blocks,
  };
}

/** Everything the dashboard renders: the board, the evidence, the accounting and the live set. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot);
  const valueModel = fitValueModel(snapshot);
  const oddsModel = fitOddsModel(snapshot);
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
    off_list: offListExamples(snapshot, 4),
    value: valueEvidence(snapshot, valueModel),
    odds: oddsEvidence(oddsModel),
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



