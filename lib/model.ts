// Token Radar v2 — original model, written for this entry.
// Idea in one line: price the launch that has not happened, then discount it
// by how often comparable protocols record a token at all, and show the
// held-out error of both halves next to every number they produce.
//
//   implied = value_if_launched x peer_token_odds        (risk-adjusted)
//   value   = Huber-robust log-log fit of mcap on TVL, with shrunk
//             category offsets, trained on peer protocols that already
//             record a token with a positive market cap. An age +
//             age-missing + chain-count variant is tested against the
//             base on BOTH held-out tests (5-fold CV and walk-forward)
//             and kept only if it improves both; winning one test and
//             losing the other is not enough, and the full 2x2 table
//             plus the verdict are reported either way.
//   odds    = L2 logistic regression on the whole peer universe
//             (has-token ~ size, age, growth, chain count, category rate,
//             missing-value flags), fit by damped Newton/IRLS to
//             convergence; the L2 strength is chosen by the held-out
//             CV Brier over a small grid, and that selection is shown.
//
// Everything is deterministic: folds come from a slug hash, the bootstrap
// from a fixed-seed PRNG, and no clock or network is read. Two runs on the
// same snapshot produce byte-identical output.

export interface Protocol {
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
  protocols: Protocol[];
  watchlist: string[];
}

export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Snapshot;
  if (!Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) {
    throw new Error('snapshot: protocols/watchlist missing');
  }
  return raw;
}

// ---------------------------------------------------------------- lanes
// A protocol is a candidate for a future launch only if it is not itself a
// wrapped/staked/bridged copy of a token that already trades, and not a
// versioned relisting of a parent. These rules mirror the watchlist rule
// but drop the $50M floor, so the board covers every size the snapshot has.
const SET_ASIDE_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking',
  'Liquid Restaking', 'Restaked BTC', 'CEX',
]);
const EXCHANGE_PREFIXES = [
  'Binance', 'Coinbase', 'Bybit', 'Kraken',
  'Bitget', 'OKX', 'Bitfinex', 'Gemini',
];
const VERSION_TAIL = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

export const hasToken = (p: Protocol): boolean =>
  p.gecko_id !== null || p.symbol !== null;

const versioned = (p: Protocol): boolean => VERSION_TAIL.test(p.name);

function wrappedLike(p: Protocol): boolean {
  if (p.category !== null && SET_ASIDE_CATEGORIES.has(p.category)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  return EXCHANGE_PREFIXES.some((x) => p.name.startsWith(x));
}

/** Peer universe: not wrapped-like, not versioned — token or no token. */
const isPeer = (p: Protocol): boolean => !wrappedLike(p) && !versioned(p);

/** Ranked lane: peers that record no token yet. */
const isRanked = (p: Protocol): boolean => isPeer(p) && !hasToken(p);

export interface Lanes {
  total: number;
  live_token: number;
  ranked_pre_token: number;
  wrapped_staked_bridge_cex: number;
  versioned: number;
  peer_universe: number;
  peer_with_token: number;
  value_training: number;
  watchlist: number;
}

function accountLanes(snap: Snapshot, valueTraining: number): Lanes {
  // Disjoint partition of all protocols, in priority order, so the four
  // lanes always sum to the snapshot total.
  let live = 0, ranked = 0, wrapped = 0, vers = 0, peers = 0, peerToken = 0;
  for (const p of snap.protocols) {
    if (isPeer(p)) { peers++; if (hasToken(p)) peerToken++; }
    if (hasToken(p)) live++;
    else if (isRanked(p)) ranked++;
    else if (versioned(p)) vers++;
    else wrapped++;
  }
  return {
    total: snap.protocols.length,
    live_token: live,
    ranked_pre_token: ranked,
    wrapped_staked_bridge_cex: wrapped,
    versioned: vers,
    peer_universe: peers,
    peer_with_token: peerToken,
    value_training: valueTraining,
    watchlist: snap.watchlist.length,
  };
}

// ------------------------------------------------------------ small math
const clamp = (x: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, x));
const median = (xs: number[]): number => quantile(xs, 0.5);

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return 0;
  const pos = q * (s.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/** FNV-1a hash of the slug -> stable fold assignment, no randomness. */
function foldOf(slug: string, folds: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % folds;
}

/** mulberry32: tiny seeded PRNG for the bootstrap. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------- value-if-launched fit
// Two variants are compared on two held-out tests:
//   'base'       log(mcap) ~ log(TVL) + shrunk category offset
//   'age_chains' the same plus age, an age-missing flag, and chain count
// Selection rule (strict, and applied programmatically below): the
// added terms are kept only if they improve BOTH the 5-fold CV median
// multiplicative error AND the walk-forward median error. Improving
// one while worsening the other rejects them — a term that only helps
// on shuffled folds but hurts when trained on the past and judged on
// the newer half has not earned its place. All four numbers and the
// verdict sentence are reported, so a rejected variant stays visible
// instead of being silently dropped.
type ValueVariant = 'base' | 'age_chains';

interface ValueFit {
  variant: ValueVariant;
  coef: number[];          // [intercept, logTVL, (age, ageMissing, chains)]
  offsets: Map<string, number>; // shrunk per-category log offsets
  residQ10: number;
  residQ90: number;
  residSigma: number;
  n: number;
}

const catOf = (p: Protocol): string => p.category ?? 'Uncategorised';

/** Years since listing, or null when the snapshot records no date. */
function ageOrNull(p: Protocol, asOfMs: number): number | null {
  if (!p.listed_at) return null;
  const t = Date.parse(`${p.listed_at}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return clamp((asOfMs - t) / (365.25 * 86_400_000), 0, 8);
}

/** Scaled age term shared by both models: min(age,6)/3, 1/3 if unknown. */
function ageTerm(p: Protocol, asOfMs: number): number {
  const age = ageOrNull(p, asOfMs);
  return age === null ? 1 / 3 : Math.min(age, 6) / 3;
}

const chainTerm = (p: Protocol): number => Math.min(p.chains.length, 8) / 4;

function valueDesign(p: Protocol, variant: ValueVariant, asOfMs: number): number[] {
  const row = [1, Math.log(Math.max(p.tvl_usd, 1))];
  if (variant === 'age_chains') {
    row.push(ageTerm(p, asOfMs), ageOrNull(p, asOfMs) === null ? 1 : 0, chainTerm(p));
  }
  return row;
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    }
    if (Math.abs(M[piv]![col]!) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv]!, M[col]!];
    for (let r = col + 1; r < n; r++) {
      const f = M[r]![col]! / M[col]![col]!;
      for (let c = col; c <= n; c++) M[r]![c]! -= f * M[col]![c]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let acc = M[r]![n]!;
    for (let c = r + 1; c < n; c++) acc -= M[r]![c]! * x[c]!;
    x[r] = acc / M[r]![r]!;
  }
  return x;
}

/**
 * Huber IRLS for log(mcap) on the variant's design. A plain least-squares
 * fit is dragged around by a handful of protocols whose token is worth
 * many times their TVL (or almost nothing); Huber weights cap each row's
 * pull. Category offsets are then the shrunk mean residual per category:
 * offset * n/(n+8), only where at least 3 training rows support one.
 */
function fitValue(train: Protocol[], variant: ValueVariant, asOfMs: number): ValueFit {
  const X = train.map((p) => valueDesign(p, variant, asOfMs));
  const ys = train.map((p) => Math.log(p.mcap_usd!));
  const d = X[0]!.length;
  let coef = new Array<number>(d).fill(0);
  coef[1] = 1;
  // Start from OLS, then reweight, until the coefficients stop moving.
  for (let iter = 0; iter < 60; iter++) {
    const resid = ys.map((y, i) => y - X[i]!.reduce((s, x, j) => s + x * coef[j]!, 0));
    const scale = Math.max(1.4826 * median(resid.map(Math.abs)), 1e-6);
    const k = 1.345 * scale;
    const A = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    const rhs = new Array<number>(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      const r = Math.abs(resid[i]!);
      const w = iter === 0 ? 1 : (r <= k ? 1 : k / r);
      for (let j = 0; j < d; j++) {
        rhs[j]! += w * X[i]![j]! * ys[i]!;
        for (let m = 0; m < d; m++) A[j]![m]! += w * X[i]![j]! * X[i]![m]!;
      }
    }
    // A whisper of ridge (intercept exempt) keeps the normal equations
    // non-singular on resampled bootstrap training sets.
    for (let j = 1; j < d; j++) A[j]![j]! += 1e-6;
    const next = solveLinear(A, rhs);
    if (next === null) break;
    const moved = Math.max(...next.map((v, j) => Math.abs(v - coef[j]!)));
    coef = next;
    if (moved < 1e-10) break;
  }
  const line = (i: number): number => X[i]!.reduce((s, x, j) => s + x * coef[j]!, 0);
  // Shrunk category offsets from the residuals of the line.
  const byCat = new Map<string, number[]>();
  train.forEach((p, i) => {
    const list = byCat.get(catOf(p)) ?? [];
    list.push(ys[i]! - line(i));
    byCat.set(catOf(p), list);
  });
  const offsets = new Map<string, number>();
  for (const [cat, rs] of byCat) {
    if (rs.length >= 3) {
      const mean = rs.reduce((s, r) => s + r, 0) / rs.length;
      offsets.set(cat, mean * (rs.length / (rs.length + 8)));
    }
  }
  const finalResid = train.map((p, i) =>
    ys[i]! - (line(i) + (offsets.get(catOf(p)) ?? 0)));
  const mean = finalResid.reduce((s, r) => s + r, 0) / finalResid.length;
  const sigma = Math.sqrt(
    finalResid.reduce((s, r) => s + (r - mean) ** 2, 0) / finalResid.length);
  return {
    variant, coef, offsets,
    residQ10: quantile(finalResid, 0.1),
    residQ90: quantile(finalResid, 0.9),
    residSigma: sigma,
    n: train.length,
  };
}

const predictLogValue = (fit: ValueFit, p: Protocol, asOfMs: number): number =>
  valueDesign(p, fit.variant, asOfMs).reduce((s, x, j) => s + x * fit.coef[j]!, 0) +
  (fit.offsets.get(catOf(p)) ?? 0);

// ------------------------------------------------------- token-odds fit
// Features are deliberately plain, comparably scaled, and inspectable.
// The category token rate is the strongest signal and the easiest to
// leak, so in cross-validation it is recomputed from the training fold
// only, every time. Missing age/growth get a neutral term plus an
// explicit flag, so "unknown" is a state the model can price instead of
// silently pretending to be a 1-year-old protocol with flat TVL.
interface OddsFit {
  weights: number[];
  catRate: Map<string, number>;
  baseRate: number;
  lambda: number;
}

function categoryRates(rows: Protocol[]): { rates: Map<string, number>; base: number } {
  const base = rows.filter(hasToken).length / Math.max(rows.length, 1);
  const agg = new Map<string, { n: number; t: number }>();
  for (const p of rows) {
    const e = agg.get(catOf(p)) ?? { n: 0, t: 0 };
    e.n++; if (hasToken(p)) e.t++;
    agg.set(catOf(p), e);
  }
  const rates = new Map<string, number>();
  // Laplace-style smoothing (t+2)/(n+4): a prior of 4 protocols at 50%,
  // light enough that a small category's own record still speaks.
  for (const [cat, e] of agg) rates.set(cat, (e.t + 2) / (e.n + 4));
  return { rates, base };
}

function ageYears(p: Protocol, asOfMs: number): number {
  return ageOrNull(p, asOfMs) ?? 1;
}

function oddsFeatures(p: Protocol, rates: Map<string, number>, asOfMs: number): number[] {
  return [
    1,
    Math.log10(Math.max(p.tvl_usd, 1)) - 7,             // size, centred at $10M
    ageTerm(p, asOfMs),                                 // min(age,6)/3, 1/3 if unknown
    ageOrNull(p, asOfMs) === null ? 1 : 0,              // age-missing flag
    clamp(p.change_7d ?? 0, -30, 30) / 30,              // clipped 7d growth, in [-1, 1]
    p.change_7d === null ? 1 : 0,                       // growth-missing flag
    chainTerm(p),                                       // min(chains,8)/4
    rates.get(catOf(p)) ?? 0.5,                         // smoothed category token rate
  ];
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

/**
 * L2 logistic regression by damped Newton/IRLS on the mean-loss
 * objective  mean NLL + (lambda/2) * sum_{j>0} w_j^2  (intercept
 * unpenalised). The earlier decaying-step gradient descent stopped far
 * from the optimum under a lambda two orders of magnitude larger than
 * the grid below; Newton with a halving line search converges to a
 * gradient norm under 1e-9, deterministically, in a handful of steps.
 */
function fitOdds(rows: Protocol[], asOfMs: number, lambda: number): OddsFit {
  const { rates, base } = categoryRates(rows);
  const X = rows.map((p) => oddsFeatures(p, rates, asOfMs));
  const y = rows.map((p) => (hasToken(p) ? 1 : 0));
  const d = X[0]!.length;
  const n = X.length;
  const loss = (w: number[]): number => {
    let total = 0;
    for (let i = 0; i < n; i++) {
      const z = X[i]!.reduce((s, x, j) => s + x * w[j]!, 0);
      total += Math.log1p(Math.exp(-Math.abs(z))) + Math.max(z, 0) - y[i]! * z;
    }
    let pen = 0;
    for (let j = 1; j < d; j++) pen += w[j]! * w[j]!;
    return total / n + (lambda / 2) * pen;
  };
  let w = new Array<number>(d).fill(0);
  for (let step = 0; step < 100; step++) {
    const grad = new Array<number>(d).fill(0);
    const hess = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    for (let i = 0; i < n; i++) {
      const z = X[i]!.reduce((s, x, j) => s + x * w[j]!, 0);
      const pHat = sigmoid(z);
      const err = pHat - y[i]!;
      const v = Math.max(pHat * (1 - pHat), 1e-9);
      for (let j = 0; j < d; j++) {
        grad[j]! += err * X[i]![j]!;
        for (let m = 0; m < d; m++) hess[j]![m]! += v * X[i]![j]! * X[i]![m]!;
      }
    }
    for (let j = 0; j < d; j++) {
      grad[j]! /= n;
      for (let m = 0; m < d; m++) hess[j]![m]! /= n;
      if (j > 0) { grad[j]! += lambda * w[j]!; hess[j]![j]! += lambda; }
    }
    if (Math.max(...grad.map(Math.abs)) < 1e-10) break;
    const delta = solveLinear(hess, grad);
    if (delta === null) break;
    // Halving line search: accept only a step that lowers the objective.
    const before = loss(w);
    let t = 1;
    let next = w.map((v, j) => v - delta[j]!);
    while (loss(next) > before && t > 1e-6) {
      t /= 2;
      next = w.map((v, j) => v - t * delta[j]!);
    }
    w = next;
  }
  return { weights: w, catRate: rates, baseRate: base, lambda };
}

const predictOdds = (fit: OddsFit, p: Protocol, asOfMs: number): number =>
  clamp(sigmoid(oddsFeatures(p, fit.catRate, asOfMs)
    .reduce((s, x, j) => s + x * fit.weights[j]!, 0)), 0.01, 0.97);

// ------------------------------------------------------------ validation
export interface Metrics {
  value_cv_median_x: number;       // held-out median multiplicative error, chosen variant
  value_cv_median_x_base: number;  // same folds, base variant
  value_cv_median_x_age_chains: number; // same folds, age+chains variant
  value_variant: ValueVariant;     // variant the board actually uses
  value_naive_cv_median_x: number; // same folds, naive median mcap/TVL baseline
  value_walkforward_median_x: number; // chosen variant, older half -> newer half
  value_walkforward_median_x_base: number;
  value_walkforward_median_x_age_chains: number;
  value_interval_coverage: number; // chosen variant: share of held-out inside the 80% band
  value_interval_coverage_base: number;
  value_interval_coverage_age_chains: number;
  value_terms_kept: boolean;       // did the added terms improve BOTH tests?
  value_selection_verdict: string; // the 2x2 verdict, generated from the numbers
  odds_auc: number;
  odds_brier: number;
  odds_base_brier: number;
  odds_lambda: number;             // L2 strength chosen by CV Brier
  odds_lambda_grid: { lambda: number; brier: number; auc: number }[];
  value_a: number;
  value_b: number;
  value_extra_coef: number[];      // [age, ageMissing, chains] if that variant won, else []
  value_sigma: number;
  odds_weights: number[];
}

function validateValue(train: Protocol[], asOfMs: number): Pick<Metrics,
  'value_cv_median_x' | 'value_cv_median_x_base' | 'value_cv_median_x_age_chains' |
  'value_variant' | 'value_naive_cv_median_x' |
  'value_walkforward_median_x' | 'value_walkforward_median_x_base' |
  'value_walkforward_median_x_age_chains' | 'value_interval_coverage' |
  'value_interval_coverage_base' | 'value_interval_coverage_age_chains' |
  'value_terms_kept' | 'value_selection_verdict'> {
  const FOLDS = 5;
  // Test 1 of 2: both variants judged on identical held-out folds.
  const perVariant = (variant: ValueVariant) => {
    const absErr: number[] = [];
    let covered = 0, held = 0;
    for (let f = 0; f < FOLDS; f++) {
      const tr = train.filter((p) => foldOf(p.slug, FOLDS) !== f);
      const te = train.filter((p) => foldOf(p.slug, FOLDS) === f);
      if (tr.length === 0 || te.length === 0) continue;
      const fit = fitValue(tr, variant, asOfMs);
      for (const p of te) {
        const actual = Math.log(p.mcap_usd!);
        const pred = predictLogValue(fit, p, asOfMs);
        absErr.push(Math.abs(actual - pred));
        if (actual >= pred + fit.residQ10 && actual <= pred + fit.residQ90) covered++;
        held++;
      }
    }
    return { medianX: Math.exp(median(absErr)), coverage: held ? covered / held : 0 };
  };
  const base = perVariant('base');
  const extra = perVariant('age_chains');

  // Test 2 of 2: walk-forward for BOTH variants — fit on the older half
  // by listing date, judge on the newer half. Computed before selection,
  // because the rule below needs both tests for both variants.
  const dated = train.filter((p) => p.listed_at !== null)
    .sort((x, y) => (x.listed_at! < y.listed_at! ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const walkForward = (variant: ValueVariant): number => {
    const fit = fitValue(dated.slice(0, half), variant, asOfMs);
    const errs = dated.slice(half).map((p) =>
      Math.abs(Math.log(p.mcap_usd!) - predictLogValue(fit, p, asOfMs)));
    return Math.exp(median(errs));
  };
  const baseWf = walkForward('base');
  const extraWf = walkForward('age_chains');

  // The strict rule, applied to the recomputed numbers (never assumed):
  // added terms are kept only if they improve BOTH held-out tests.
  const cvImproves = extra.medianX < base.medianX;
  const wfImproves = extraWf < baseWf;
  const termsKept = cvImproves && wfImproves;
  const variant: ValueVariant = termsKept ? 'age_chains' : 'base';
  const chosen = termsKept ? extra : base;
  const chosenWf = termsKept ? extraWf : baseWf;
  const fx = (x: number): string => `×${round(x, 3)}`;
  const verdict = termsKept
    ? `The added age/age-missing/chain terms improved both held-out tests ` +
      `(CV ${fx(extra.medianX)} vs ${fx(base.medianX)}; walk-forward ` +
      `${fx(extraWf)} vs ${fx(baseWf)}), so under the both-tests rule they are kept.`
    : `The added age/age-missing/chain terms ` +
      (cvImproves && !wfImproves
        ? `improved CV (${fx(extra.medianX)} vs ${fx(base.medianX)}) but worsened ` +
          `walk-forward (${fx(extraWf)} vs ${fx(baseWf)})`
        : !cvImproves && wfImproves
          ? `worsened CV (${fx(extra.medianX)} vs ${fx(base.medianX)}) while improving ` +
            `walk-forward (${fx(extraWf)} vs ${fx(baseWf)})`
          : `improved neither test (CV ${fx(extra.medianX)} vs ${fx(base.medianX)}; ` +
            `walk-forward ${fx(extraWf)} vs ${fx(baseWf)})`) +
      `, so under the both-tests rule they are rejected and the base model stands.`;

  const absNaive: number[] = [];
  for (let f = 0; f < FOLDS; f++) {
    const tr = train.filter((p) => foldOf(p.slug, FOLDS) !== f);
    const te = train.filter((p) => foldOf(p.slug, FOLDS) === f);
    if (tr.length === 0 || te.length === 0) continue;
    const naiveRatio = median(tr.map((p) => p.mcap_usd! / Math.max(p.tvl_usd, 1)));
    for (const p of te) {
      absNaive.push(Math.abs(
        Math.log(p.mcap_usd!) - Math.log(naiveRatio * Math.max(p.tvl_usd, 1))));
    }
  }
  return {
    value_cv_median_x: round(chosen.medianX, 3),
    value_cv_median_x_base: round(base.medianX, 3),
    value_cv_median_x_age_chains: round(extra.medianX, 3),
    value_variant: variant,
    value_naive_cv_median_x: round(Math.exp(median(absNaive)), 3),
    value_walkforward_median_x: round(chosenWf, 3),
    value_walkforward_median_x_base: round(baseWf, 3),
    value_walkforward_median_x_age_chains: round(extraWf, 3),
    value_interval_coverage: round(chosen.coverage, 3),
    value_interval_coverage_base: round(base.coverage, 3),
    value_interval_coverage_age_chains: round(extra.coverage, 3),
    value_terms_kept: termsKept,
    value_selection_verdict: verdict,
  };
}

// L2 strengths tried, in mean-loss units. The winner is picked by the
// held-out CV Brier itself; the full grid is reported on the dashboard,
// so the selection (and its small optimism: the reported Brier is the
// selection CV, not a nested one) is visible rather than hidden.
const ODDS_LAMBDAS = [0.002, 0.005, 0.02, 0.08];

function oddsCv(peers: Protocol[], asOfMs: number, lambda: number):
  { auc: number; brier: number; baseBrier: number } {
  const FOLDS = 5;
  const scored: { p: number; y: number }[] = [];
  for (let f = 0; f < FOLDS; f++) {
    const tr = peers.filter((p) => foldOf(p.slug, FOLDS) !== f);
    const te = peers.filter((p) => foldOf(p.slug, FOLDS) === f);
    if (tr.length === 0 || te.length === 0) continue;
    const fit = fitOdds(tr, asOfMs, lambda); // category rates from training fold only
    for (const p of te) scored.push({ p: predictOdds(fit, p, asOfMs), y: hasToken(p) ? 1 : 0 });
  }
  const base = peers.filter(hasToken).length / peers.length;
  const brier = scored.reduce((s, r) => s + (r.p - r.y) ** 2, 0) / scored.length;
  const baseBrier = scored.reduce((s, r) => s + (base - r.y) ** 2, 0) / scored.length;
  // AUC by rank statistic, ties count half.
  const pos = scored.filter((r) => r.y === 1), neg = scored.filter((r) => r.y === 0);
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a.p > b.p ? 1 : a.p === b.p ? 0.5 : 0;
  return { auc: wins / Math.max(pos.length * neg.length, 1), brier, baseBrier };
}

function validateOdds(peers: Protocol[], asOfMs: number):
  Pick<Metrics, 'odds_auc' | 'odds_brier' | 'odds_base_brier' | 'odds_lambda' | 'odds_lambda_grid'> {
  const grid = ODDS_LAMBDAS.map((lambda) => ({ lambda, ...oddsCv(peers, asOfMs, lambda) }));
  const best = grid.reduce((a, b) => (b.brier < a.brier ? b : a));
  return {
    odds_auc: round(best.auc, 3),
    odds_brier: round(best.brier, 4),
    odds_base_brier: round(best.baseBrier, 4),
    odds_lambda: best.lambda,
    odds_lambda_grid: grid.map((g) => ({
      lambda: g.lambda, brier: round(g.brier, 4), auc: round(g.auc, 3),
    })),
  };
}

const round = (x: number, dp: number): number => {
  const f = 10 ** dp;
  return Math.round(x * f) / f;
};

// ------------------------------------------------------------ farm plans
// Rough per-transaction gas in USD by chain, for costing a farm honestly.
// Unknown chains get a mid estimate; Bitcoin-native activity is priced as
// the expensive case it is.
const GAS_USD: Record<string, number> = {
  Ethereum: 6.5, Bitcoin: 4.0, Tron: 1.2, Solana: 0.02, Base: 0.05,
  Arbitrum: 0.08, Optimism: 0.05, Polygon: 0.03, Binance: 0.25,
  Avalanche: 0.06, Linea: 0.04, Mantle: 0.03, Sonic: 0.02, Sui: 0.03,
  'Hyperliquid L1': 0.05, Monad: 0.03, Plasma: 0.03, 'Robinhood Chain': 0.05,
  Ripple: 0.05, Berachain: 0.04, Scroll: 0.04, Blast: 0.04, Sei: 0.03,
  Aptos: 0.03, Near: 0.02, Cardano: 0.4, TON: 0.05,
};
const gasFor = (chain: string): number => GAS_USD[chain] ?? 0.35;

// What "using the protocol" concretely means, by category. The generic
// fallback still names a real action rather than a slogan.
const CATEGORY_ACTION: Record<string, string> = {
  Lending: 'supply a stablecoin or blue-chip collateral to its main market and borrow a small amount against it, so both sides of the book carry your address',
  Dexs: 'provide liquidity to a deep pair you would hold anyway and route a few genuine swaps through the interface each week',
  Yield: 'deposit into its flagship vault and let the position compound rather than hopping between pools',
  'Yield Aggregator': 'deposit into its largest auto-compounding vault and leave the receipt token staked if the app offers a boost',
  'Risk Curators': 'allocate to a curated vault with transparent collateral and keep the receipt token in the same wallet',
  'Onchain Capital Allocator': 'fund one of its allocator strategies with a single deposit and track the strategy reports weekly',
  RWA: 'mint or buy its tokenised asset through the official flow and hold it in your own wallet, completing any KYC the issuer requires',
  Derivatives: 'open a small, hedged perpetual position and keep margin topped up instead of chasing leverage',
  'Basis Trading': 'run the cash-and-carry basis trade it is built for, sized so funding swings cannot liquidate you',
  CDP: 'mint its stablecoin against over-collateralised blue-chip collateral and keep the ratio comfortably above liquidation',
  Restaking: 'restake through its official contracts and delegate to an operator with a public track record',
  'Staking Pool': 'stake through its pool and hold the liquid receipt rather than unstaking between snapshots',
  'Liquidity Manager': 'place liquidity under its manager in a major pair and let it rebalance instead of withdrawing weekly',
  Indexes: 'buy and hold its index token in your own wallet rather than on an exchange',
  Farm: 'stake in its main farm with a pair you already hold, and compound rewards back in weekly',
  'Leveraged Farming': 'open a low-leverage farm position only if you can monitor liquidation price daily',
  Launchpad: 'take part in a launch through the official sale flow with a small ticket you can afford to lose entirely',
  Chain: 'bridge a working balance over, use two or three native apps weekly, and keep activity spread across months',
  Privacy: 'use its privacy tool for a genuine small transfer and keep records for your own tax reporting',
  Synthetics: 'mint a synthetic asset against over-collateral and hold it rather than trading in and out',
  Payments: 'route a real payment through it and keep the merchant or recipient side active',
  'Prediction Market': 'place small, informed positions in liquid markets and settle them through the official interface',
  Insurance: 'buy a small cover policy on a position you actually hold, or underwrite with a capped amount',
  'Token Locker': 'lock a small amount for the longest term you are genuinely comfortable with',
  'Anchor BTC': 'bridge a small BTC amount through its official route and hold the receipt on the destination chain',
  'Decentralized BTC': 'mint its BTC wrapper with a small amount and use it in one lending market',
  'Dual-Token Stablecoin': 'hold both sides of its stablecoin design in modest size rather than farming one side only',
  'Algo-Stables': 'hold its stablecoin in modest size only, sized for depeg risk',
  'Stablecoin Issuer': 'mint and hold its stablecoin through the official flow, in size you can exit in one trade',
  'Stablecoin Wrapper': 'wrap a small stablecoin balance and use the wrapped form in one partner app',
  'Collateral Markets': 'post collateral and take a small loan so the account shows both sides',
  'CDP Manager': 'open a managed CDP with a conservative collateral ratio',
  'Options Vault': 'deposit into its options vault for at least two full epochs',
  Options: 'buy a small, defined-risk options position and let it settle on-chain',
  'Governance Incentives': 'vote or delegate through its governance flow and keep the position through a full epoch',
  'AI Agents': 'use the agent product for a real task weekly and keep any credits or stake in your wallet',
  'Decentralized AI': 'run or fund a small compute job through its network rather than only holding a receipt',
  CeDeFi: 'keep a modest balance working in its on-chain product, not only on the centralised side',
  'Cross Chain Bridge': 'bridge a working balance both ways through its official route, in modest size',
  'Crypto Card Issuer': 'spend through its card for genuine purchases and keep the linked wallet funded',
  DOR: 'hold its oracle-linked position through the official flow in modest size',
};
const genericAction = (cat: string): string =>
  `use its core ${cat.toLowerCase()} product the way a real user would — one genuine position, held, not a burst of empty transactions`;

export interface FarmEconomics {
  capital_usd: number;
  chain: string;
  gas_per_tx_usd: number;
  est_txs: number;
  est_gas_usd: number;
  time_hours: number;
  time_cost_usd: number;
  gross_scenario_usd: number;  // pro-rata share of implied value at this capital
  net_scenario_usd: number;
  net_per_1k_usd: number;
  verdict: 'FARM' | 'MARGINAL' | 'WAIT';
}

function farmEconomics(p: Protocol, implied: number): FarmEconomics {
  // Capital tier scales with how much company the farmer keeps: in a huge
  // protocol a small ticket is a rounding error; in a small one it is not.
  const capital = p.tvl_usd >= 500_000_000 ? 5_000 : p.tvl_usd >= 80_000_000 ? 1_000 : 250;
  const chains = p.chains.length ? p.chains : ['Ethereum'];
  const chain = [...chains].sort((x, y) => gasFor(x) - gasFor(y))[0]!;
  const gasPerTx = gasFor(chain);
  const txs = 6;
  const gas = gasPerTx * txs;
  const hours = 2.5;
  const timeCost = hours * 12; // $12/h opportunity cost, stated openly
  // Pro-rata scenario: if the risk-adjusted implied value were shared in
  // proportion to TVL, this capital's slice. A scenario, not a forecast —
  // real distributions favour early, sticky, sybil-resistant users.
  const gross = (implied / Math.max(p.tvl_usd, 1)) * capital;
  const net = gross - gas - timeCost;
  const netPer1k = (net / capital) * 1_000;
  const verdict = netPer1k >= 25 ? 'FARM' : netPer1k >= -15 ? 'MARGINAL' : 'WAIT';
  return {
    capital_usd: capital, chain,
    gas_per_tx_usd: round(gasPerTx, 3), est_txs: txs,
    est_gas_usd: round(gas, 2), time_hours: hours,
    time_cost_usd: timeCost,
    gross_scenario_usd: round(gross, 2),
    net_scenario_usd: round(net, 2),
    net_per_1k_usd: round(netPer1k, 2),
    verdict,
  };
}

const money = (x: number): string => {
  const trim = (v: number): string => v.toFixed(1).replace(/\.0$/, '');
  if (x >= 1_000_000_000) return `$${trim(x / 1_000_000_000)}B`;
  if (x >= 1_000_000) return `$${x >= 10_000_000 ? Math.round(x / 1_000_000) : trim(x / 1_000_000)}M`;
  if (x >= 1_000) return `$${x >= 10_000 ? Math.round(x / 1_000) : trim(x / 1_000)}k`;
  return `$${x.toFixed(x < 10 ? 2 : 0)}`;
};

function farmSteps(p: Protocol, econ: FarmEconomics, odds: number): string[] {
  const cat = catOf(p);
  const action = CATEGORY_ACTION[cat] ?? genericAction(cat);
  const growth = p.change_7d === null ? 'unreported' : `${p.change_7d >= 0 ? '+' : ''}${p.change_7d.toFixed(1)}%`;
  const holdWeeks = p.tvl_usd >= 200_000_000 ? 12 : p.tvl_usd >= 50_000_000 ? 8 : 6;
  const steps = [
    `Verify first: ${p.name} records no token in this snapshot, which is not a promise of an airdrop. Confirm the official app and contract addresses from the project's own channels before connecting a wallet, and never sign blind approvals.`,
    `Size it: put about ${money(econ.capital_usd)} to work on ${econ.chain}, the cheapest of its ${p.chains.length} listed chain${p.chains.length === 1 ? '' : 's'} at roughly ${money(econ.gas_per_tx_usd)} gas per transaction, against ${money(p.tvl_usd)} of TVL — enough to register as a real user without dominating your risk.`,
    `Do the core action: ${action}. One genuine, held position beats a burst of empty transactions if a future distribution rewards sticky usage.`,
    `Hold ${holdWeeks}+ weeks and check weekly: TVL moved ${growth} in the last 7 days in this snapshot; log your position, rewards and any points balance each week, and top up only from the original budget.`,
    `Cost check: budget about ${econ.est_txs} transactions (${money(econ.est_gas_usd)} gas on ${econ.chain}) plus ~${econ.time_hours} hours of attention (${money(econ.time_cost_usd)} at $12/h). The pro-rata scenario nets ${money(econ.net_scenario_usd)} on ${money(econ.capital_usd)}, ${money(econ.net_per_1k_usd)} per $1,000 — verdict ${econ.verdict}.`,
    `Exit rule: unwind if 7-day TVL falls more than 25% twice in a row, if contracts change without a clear official announcement, or if a token launches and trades below the value your time already cost. Peer odds here are ${(odds * 100).toFixed(0)}% — a proxy from comparable protocols, not a guarantee.`,
  ];
  // Gate shape: 5-7 steps, each 20-600 chars. Trim defensively, never pad.
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 597)}...` : s));
}

// ----------------------------------------------------------------- board
export interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_years: number;
  watchlist: boolean;
  value_if_launched_usd: number;
  odds: number;
  band_low_usd: number;
  band_high_usd: number;
  rank_low: number;
  rank_high: number;
  verdict: string;
  economics: FarmEconomics;
}

export interface Radar {
  as_of: string;
  floor_usd: number;
  lanes: Lanes;
  metrics: Metrics;
  rows: BoardRow[];
  live_examples: { name: string; category: string; tvl_usd: number }[];
  categories: string[];
  chains: string[];
}

export function buildRadar(snap: Snapshot): { board: BoardRow[]; radar: Radar } {
  const asOfMs = Date.parse(`${snap.as_of}T00:00:00Z`);
  const peers = snap.protocols.filter(isPeer);
  const ranked = snap.protocols.filter(isRanked);
  const valueTrain = peers.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);

  const valueVal = validateValue(valueTrain, asOfMs);
  const oddsVal = validateOdds(peers, asOfMs);
  const valueFit = fitValue(valueTrain, valueVal.value_variant, asOfMs);
  const oddsFit = fitOdds(peers, asOfMs, oddsVal.odds_lambda);
  const metrics: Metrics = {
    ...valueVal,
    ...oddsVal,
    value_a: round(valueFit.coef[0]!, 4),
    value_b: round(valueFit.coef[1]!, 4),
    value_extra_coef: valueFit.coef.slice(2).map((c) => round(c, 4)),
    value_sigma: round(valueFit.residSigma, 4),
    odds_weights: oddsFit.weights.map((w) => round(w, 4)),
  };

  const watch = new Set(snap.watchlist);
  interface Scored { p: Protocol; value: number; odds: number; implied: number }
  const scored: Scored[] = ranked.map((p) => {
    const value = Math.exp(predictLogValue(valueFit, p, asOfMs));
    const odds = predictOdds(oddsFit, p, asOfMs);
    return { p, value, odds, implied: Math.max(1, Math.round(value * odds)) };
  }).sort((x, y) => y.implied - x.implied || (x.p.slug < y.p.slug ? -1 : 1));

  // Bootstrap rank ranges: refit the value model on resampled training
  // rows, jitter odds by the CV Brier scale, re-rank, and keep each row's
  // 10-90% rank band. Seeded, so the board is reproducible.
  const BOOT = 200;
  const rand = rng(0x5eed1234);
  const rankSamples = new Map<string, number[]>(scored.map((s) => [s.p.slug, []]));
  const oddsJitter = Math.sqrt(Math.max(metrics.odds_brier, 0.01)) * 0.5;
  for (let iter = 0; iter < BOOT; iter++) {
    const resample = valueTrain.map(() =>
      valueTrain[Math.floor(rand() * valueTrain.length)]!);
    const fit = fitValue(resample, valueVal.value_variant, asOfMs);
    const trial = scored.map((s) => {
      const v = Math.exp(predictLogValue(fit, s.p, asOfMs));
      const o = clamp(s.odds + (rand() * 2 - 1) * oddsJitter, 0.01, 0.97);
      return { slug: s.p.slug, implied: v * o };
    }).sort((x, y) => y.implied - x.implied || (x.slug < y.slug ? -1 : 1));
    trial.forEach((t, i) => rankSamples.get(t.slug)!.push(i + 1));
  }

  const rows: BoardRow[] = scored.map((s, i) => {
    const econ = farmEconomics(s.p, s.implied);
    const samples = rankSamples.get(s.p.slug)!;
    return {
      slug: s.p.slug,
      name: s.p.name,
      rank: i + 1,
      implied_value_usd: s.implied,
      farm_steps: farmSteps(s.p, econ, s.odds),
      category: catOf(s.p),
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      listed_at: s.p.listed_at,
      age_years: round(ageYears(s.p, asOfMs), 2),
      watchlist: watch.has(s.p.slug),
      value_if_launched_usd: Math.round(s.value),
      odds: round(s.odds, 4),
      band_low_usd: Math.max(1, Math.round(s.value * Math.exp(valueFit.residQ10) * s.odds)),
      band_high_usd: Math.round(s.value * Math.exp(valueFit.residQ90) * s.odds),
      rank_low: Math.round(quantile(samples, 0.1)),
      rank_high: Math.round(quantile(samples, 0.9)),
      verdict: econ.verdict,
      economics: econ,
    };
  });

  const live = snap.protocols.filter(hasToken)
    .sort((x, y) => y.tvl_usd - x.tvl_usd).slice(0, 6)
    .map((p) => ({ name: p.name, category: catOf(p), tvl_usd: p.tvl_usd }));

  const radar: Radar = {
    as_of: snap.as_of,
    floor_usd: snap.floor_usd,
    lanes: accountLanes(snap, valueTrain.length),
    metrics,
    rows,
    live_examples: live,
    categories: [...new Set(rows.map((r) => r.category))].sort(),
    chains: [...new Set(rows.flatMap((r) => r.chains))].sort(),
  };
  return { board: rows, radar };
}

/** Gate-shape self-check; returns an issue string or null. */
export function boardIssue(board: BoardRow[], snap: Snapshot): string | null {
  if (board.length === 0) return 'board is empty';
  const slugs = new Set(board.map((r) => r.slug));
  for (const slug of snap.watchlist) {
    if (!slugs.has(slug)) return `watchlist slug ${slug} is not on the board`;
  }
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    if (r.rank !== i + 1) return `row ${r.slug}: rank ${r.rank}, expected ${i + 1}`;
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0) {
      return `row ${r.slug}: implied_value_usd must be a positive integer`;
    }
    if (i > 0 && r.implied_value_usd > board[i - 1]!.implied_value_usd) {
      return `row ${r.slug}: implied value rises with rank`;
    }
    if (r.farm_steps.length < 5 || r.farm_steps.length > 7) {
      return `row ${r.slug}: ${r.farm_steps.length} farm steps, expected 5-7`;
    }
    for (const step of r.farm_steps) {
      if (step.length < 20 || step.length > 600) {
        return `row ${r.slug}: farm step of ${step.length} chars, expected 20-600`;
      }
    }
  }
  return null;
}

export function dataScript(radar: Radar): string {
  return `window.RADAR = ${JSON.stringify(radar)};\n`;
}
