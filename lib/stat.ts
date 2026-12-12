// Small, deterministic numerical core for the token radar: a seeded PRNG, FNV-1a, robust
// least squares, L2 logistic regression and the held-out metrics the dashboard prints.
// Everything here is standard library only and depends on no clock, no locale and no randomness
// other than the seed it is handed.

/** mulberry32: a 32-bit seeded PRNG. The same seed gives the same stream on every run. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over a string: a deterministic fold id and the board checksum. */
export function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

/** The median of a copy, sorted numerically. */
export function median(values: number[]): number {
  return quantileOf(values, 0.5);
}

/** A quantile of a copy, sorted numerically, with linear interpolation. */
export function quantileOf(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const a = values.slice().sort((x, y) => x - y);
  return quantile(a, q);
}

/** A quantile of an array that is already sorted ascending. */
export function quantile(sorted: number[], q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0]!;
  const at = clamp(q, 0, 1) * (n - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/** Gauss-Jordan elimination with partial pivoting. A near-zero pivot is nudged, never NaN. */
export function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => row.slice().concat([b[i]!]));
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[pivot]![col]!)) pivot = r;
    if (pivot !== col) {
      const t = M[col]!;
      M[col] = M[pivot]!;
      M[pivot] = t;
    }
    let d = M[col]![col]!;
    if (!Number.isFinite(d) || Math.abs(d) < 1e-12) d = d < 0 ? -1e-12 : 1e-12;
    for (let j = col; j <= n; j++) M[col]![j] = M[col]![j]! / d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r]![col]!;
      if (f === 0) continue;
      for (let j = col; j <= n; j++) M[r]![j] = M[r]![j]! - f * M[col]![j]!;
    }
  }
  return M.map((row) => row[n]!);
}

/** One training observation: a response, numeric features, and the category it belongs to. */
export interface Sample {
  y: number;
  x: number[];
  group: string;
}

/** A fitted linear or logistic model: an intercept, one coefficient per feature, and one
 *  shrunken deviation per non-reference category. */
export interface LinearFit {
  intercept: number;
  coef: number[];
  groupNames: string[];
  groupEffects: number[];
}

/** The design row for a sample: intercept, features, then a dummy for each group. */
function design(s: Sample, groupNames: string[]): number[] {
  const row: number[] = [1, ...s.x];
  for (const g of groupNames) row.push(s.group === g ? 1 : 0);
  return row;
}

/** Ridge least squares on a sample, optionally weighted. Non-intercept terms take the ridge. */
export function fitLinear(samples: Sample[], groupNames: string[], l2: number, weights?: number[]): LinearFit {
  const k = 1 + (samples[0]?.x.length ?? 0) + groupNames.length;
  const A: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const b = new Array<number>(k).fill(0);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const w = weights === undefined ? 1 : weights[i]!;
    const row = design(s, groupNames);
    for (let j = 0; j < k; j++) {
      b[j] += w * row[j]! * s.y;
      for (let l = 0; l < k; l++) A[j]![l] += w * row[j]! * row[l]!;
    }
  }
  for (let j = 1; j < k; j++) A[j]![j] += l2;
  const coef = solveLinear(A, b);
  return {
    intercept: coef[0] ?? 0,
    coef: coef.slice(1, 1 + (samples[0]?.x.length ?? 0)),
    groupNames: groupNames.slice(),
    groupEffects: coef.slice(1 + (samples[0]?.x.length ?? 0)),
  };
}

/** The linear predictor of a fitted model at one sample. */
export function predictLinear(fit: LinearFit, x: number[], group: string): number {
  let z = fit.intercept;
  for (let i = 0; i < fit.coef.length; i++) z += fit.coef[i]! * x[i]!;
  const at = fit.groupNames.indexOf(group);
  if (at >= 0) z += fit.groupEffects[at]!;
  return z;
}

/** Huber IRLS: start at least squares, then down-weight residuals past 1.345 robust sigmas. */
export function fitHuber(samples: Sample[], groupNames: string[], l2: number, iterations: number): LinearFit {
  let fit = fitLinear(samples, groupNames, l2);
  for (let it = 0; it < iterations; it++) {
    const residuals = samples.map((s) => s.y - predictLinear(fit, s.x, s.group));
    const center = median(residuals);
    const mad = median(residuals.map((r) => Math.abs(r - center))) || 1e-6;
    const delta = 1.345 * 1.4826 * mad;
    const weights = residuals.map((r) => (Math.abs(r) <= delta ? 1 : delta / Math.abs(r)));
    const next = fitLinear(samples, groupNames, l2, weights);
    let change = 0;
    for (let i = 0; i < fit.coef.length; i++) change = Math.max(change, Math.abs(next.coef[i]! - fit.coef[i]!));
    fit = next;
    if (change < 1e-7) break;
  }
  return fit;
}

/** L1 (median) regression by IRLS: the loss whose residual the miss metric prints. */
export function fitL1(samples: Sample[], groupNames: string[], l2: number, iterations: number): LinearFit {
  let fit = fitLinear(samples, groupNames, l2);
  for (let it = 0; it < iterations; it++) {
    const residuals = samples.map((s) => Math.abs(s.y - predictLinear(fit, s.x, s.group)));
    const next = fitLinear(samples, groupNames, l2, residuals.map((r) => 1 / Math.max(2e-3, r)));
    let change = 0;
    for (let i = 0; i < fit.coef.length; i++) change = Math.max(change, Math.abs(next.coef[i]! - fit.coef[i]!));
    fit = next;
    if (change < 1e-7) break;
  }
  return fit;
}

/** A monotone calibration map: the mean prediction of each block, both axes rising. */
export interface IsotonicMap {
  x: number[];
  y: number[];
}

/**
 * Pool-adjacent-violators on (prediction, outcome) pairs sorted by prediction, then a linear
 * interpolation between the block centres. A monotone map, so the ranking (and AUC) it is applied
 * to is untouched wherever the map rises.
 */
export function fitIsotonic(actual: number[], predicted: number[]): IsotonicMap {
  const pairs = predicted.map((p, i) => ({ p, y: actual[i]! })).sort((a, b) => a.p - b.p || a.y - b.y);
  const x: number[] = [];
  const y: number[] = [];
  const n: number[] = [];
  for (const pair of pairs) {
    x.push(pair.p);
    y.push(pair.y);
    n.push(1);
    while (y.length > 1 && y[y.length - 2]! > y[y.length - 1]!) {
      const yb = y.pop()!;
      const xb = x.pop()!;
      const nb = n.pop()!;
      const na = n[n.length - 1]!;
      y[y.length - 1] = (y[y.length - 1]! * na + yb * nb) / (na + nb);
      x[x.length - 1] = (x[x.length - 1]! * na + xb * nb) / (na + nb);
      n[n.length - 1] = na + nb;
    }
  }
  return { x, y };
}

/** The calibrated probability of a raw prediction under a monotone map. */
export function applyIsotonic(map: IsotonicMap, p: number): number {
  const { x, y } = map;
  if (x.length === 0) return p;
  if (p <= x[0]!) return y[0]!;
  if (p >= x[x.length - 1]!) return y[y.length - 1]!;
  let lo = 0;
  let hi = x.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (x[mid]! <= p) lo = mid;
    else hi = mid;
  }
  const span = x[hi]! - x[lo]!;
  if (span <= 1e-12) return y[hi]!;
  return y[lo]! + ((p - x[lo]!) / span) * (y[hi]! - y[lo]!);
}

function sigmoid(z: number): number {
  const t = clamp(z, -30, 30);
  return 1 / (1 + Math.exp(-t));
}

/** L2 logistic regression by damped Newton steps, one optional observation weight per sample. */
export function fitLogit(samples: Sample[], groupNames: string[], l2: number, iterations: number, weights?: number[]): LinearFit {
  const k = 1 + (samples[0]?.x.length ?? 0) + groupNames.length;
  let w = new Array<number>(k).fill(0);
  const rows = samples.map((s) => design(s, groupNames));
  for (let it = 0; it < iterations; it++) {
    const g = new Array<number>(k).fill(0);
    const H: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    for (let i = 0; i < samples.length; i++) {
      const row = rows[i]!;
      const sw = weights === undefined ? 1 : weights[i]!;
      let z = 0;
      for (let j = 0; j < k; j++) z += w[j]! * row[j]!;
      const p = sigmoid(z);
      const err = (p - samples[i]!.y) * sw;
      const v = sw * p * (1 - p);
      for (let j = 0; j < k; j++) {
        g[j] += err * row[j]!;
        for (let l = 0; l < k; l++) H[j]![l] += v * row[j]! * row[l]!;
      }
    }
    for (let j = 1; j < k; j++) {
      g[j] += l2 * w[j]!;
      H[j]![j] += l2;
    }
    const step = solveLinear(H, g);
    let biggest = 0;
    for (let j = 0; j < k; j++) biggest = Math.max(biggest, Math.abs(step[j]!));
    const damp = biggest > 4 ? 4 / biggest : 1;
    for (let j = 0; j < k; j++) w[j] -= damp * step[j]!;
    if (biggest * damp < 1e-9) break;
  }
  return {
    intercept: w[0] ?? 0,
    coef: w.slice(1, 1 + (samples[0]?.x.length ?? 0)),
    groupNames: groupNames.slice(),
    groupEffects: w.slice(1 + (samples[0]?.x.length ?? 0)),
  };
}

/** The logistic probability of a fitted model at one sample. */
export function predictLogit(fit: LinearFit, x: number[], group: string): number {
  return sigmoid(predictLinear(fit, x, group));
}

/** Mean squared error of probabilities. */
export function brier(actual: number[], predicted: number[]): number {
  let s = 0;
  for (let i = 0; i < actual.length; i++) { const d = predicted[i]! - actual[i]!; s += d * d; }
  return actual.length === 0 ? 0 : s / actual.length;
}

/** The area under the ROC curve, counting a tie as half a concordant pair. */
export function auc(actual: number[], predicted: number[]): number {
  let pos = 0;
  let neg = 0;
  let wins = 0;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] === 1) pos++;
    else neg++;
  }
  if (pos === 0 || neg === 0) return 0.5;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== 1) continue;
    for (let j = 0; j < actual.length; j++) {
      if (actual[j] !== 0) continue;
      if (predicted[i]! > predicted[j]!) wins++;
      else if (predicted[i]! === predicted[j]!) wins += 0.5;
    }
  }
  return wins / (pos * neg);
}

/** Ranks with ties sharing their average rank. */
function ranks(values: number[]): number[] {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v || a.i - b.i);
  const out = new Array<number>(values.length).fill(0);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1]!.v === order[i]!.v) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[order[k]!.i] = r;
    i = j + 1;
  }
  return out;
}

/** Spearman's rank correlation. */
export function spearman(a: number[], b: number[]): number {
  if (a.length < 2) return 0;
  const ra = ranks(a);
  const rb = ranks(b);
  const ma = mean(ra);
  const mb = mean(rb);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    const x = ra[i]! - ma;
    const y = rb[i]! - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da === 0 || db === 0 ? 0 : num / Math.sqrt(da * db);
}

/** One decile of the odds calibration table: how many, the mean prediction, the realised rate. */
export interface CalibrationBin {
  n: number;
  predicted: number;
  actual: number;
}

/** Equal-count calibration bins, low prediction first. */
export function calibration(actual: number[], predicted: number[], bins: number): CalibrationBin[] {
  const order = predicted.map((p, i) => ({ p, y: actual[i]! })).sort((a, b) => a.p - b.p);
  const out: CalibrationBin[] = [];
  for (let b = 0; b < bins; b++) {
    const lo = Math.floor((b * order.length) / bins);
    const hi = Math.floor(((b + 1) * order.length) / bins);
    if (hi <= lo) continue;
    const slice = order.slice(lo, hi);
    out.push({
      n: slice.length,
      predicted: mean(slice.map((s) => s.p)),
      actual: mean(slice.map((s) => s.y)),
    });
  }
  return out;
}
