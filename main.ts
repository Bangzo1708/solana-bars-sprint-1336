// Hourly Solana trend bot for a 72-bar forward window (agent-fun/bars-replay/v1).
//
// Idea: buy-and-hold is fully invested from bar one, so beating it needs two
// things at once -- be close to fully invested while the broad tape rises, and
// be mostly in cash while it falls. This bot scores every symbol each bar with
// a volatility-normalised blend of 6h and 12h momentum plus a fast/slow EMA
// gap, holds only the strongest few names whose trend is actually up, sizes
// them by score under the per-symbol weight cap, and leaves on a
// volatility-scaled trailing stop, an EMA break, or a momentum rollover.
// A portfolio drawdown brake halves exposure, then flattens, well before the
// 25% guardrail. If the tape offers nothing tradeable for a long stretch, a
// small low-cost rotation in the most liquid name keeps the trade count over
// the minimum bar without risking real money. Everything is a pure function
// of the bars seen so far: no clock, no randomness, fixed symbol order for
// every tie-break, so the two sandbox runs agree byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Fixed universe order: the deterministic tie-break everywhere below.
const ORDER = ['SOL', 'WETH', 'JITOSOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];

const FAST = 4; // fast EMA span (hours)
const SLOW = 10; // slow EMA span (hours)
const MIN_BARS = 6; // history needed before a symbol can be bought
const MAX_HOLD = 4; // most names held at once: concentration is how a trend bot outruns equal-weight buy-and-hold
const MAX_WEIGHT = 0.24; // per-symbol target ceiling (cap is 0.25)
const MAX_DEPLOY = 0.92; // most of equity ever targeted into positions
const REBALANCE_BAND = 0.06; // ignore target drift smaller than this share of equity
const MIN_HOLD_BARS = 3; // bars before a fresh position can be trimmed/exited on signal
const COOLDOWN_BARS = 8; // bars a symbol sits out after an exit
const SLIPPAGE_BPS = 250; // generous bound: hourly moves dwarf the 15bps modelled cost

interface Track {
  closes: number[]; // raw close integers as floats; only ratios are ever used
  emaFast: number;
  emaSlow: number;
  peak: number; // highest close since the current position opened
  entryBar: number; // seq the current position was first decided, -1 when flat
  lastTradeBar: number; // seq of the last order sent for this symbol
  cooldownUntil: number; // seq before which re-entry is refused
}

const tracks = new Map<string, Track>();
let peakEquity = 0;
let filledTrades = 0;
let brakeUntil = -1; // seq until which the drawdown brake keeps us flat
let rotationLeg = 0; // 0 = flat, 1 = holding the minimum-trades rotation lot

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], emaFast: 0, emaSlow: 0, peak: 0, entryBar: -1, lastTradeBar: -99, cooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function retOver(t: Track, bars: number): number {
  const n = t.closes.length;
  if (n <= bars) return 0;
  const then = t.closes[n - 1 - bars];
  return then > 0 ? t.closes[n - 1] / then - 1 : 0;
}

// Hourly return volatility over the recent window, floored so quiet majors do
// not produce absurd momentum scores and capped so wild memecoins stay sane.
function hourlyVol(t: Track): number {
  const n = t.closes.length;
  const from = Math.max(1, n - 18);
  if (n - from < 3) return 0.006;
  let mean = 0;
  const rs: number[] = [];
  for (let i = from; i < n; i++) {
    const r = t.closes[i] / t.closes[i - 1] - 1;
    rs.push(r);
    mean += r;
  }
  mean /= rs.length;
  let varSum = 0;
  for (const r of rs) varSum += (r - mean) * (r - mean);
  const sd = Math.sqrt(varSum / rs.length);
  return Math.min(0.03, Math.max(0.0025, sd));
}

interface Signal {
  symbol: string;
  score: number; // volatility-normalised momentum; >0 means trend up
  ret6: number;
  ret12: number;
  vol: number;
  aboveSlow: boolean;
}

function signal(symbol: string): Signal | null {
  const t = track(symbol);
  if (t.closes.length < MIN_BARS) return null;
  const price = t.closes[t.closes.length - 1];
  const vol = hourlyVol(t);
  const ret6 = retOver(t, 6);
  const ret12 = retOver(t, Math.min(12, t.closes.length - 1));
  const emaGap = t.emaSlow > 0 ? t.emaFast / t.emaSlow - 1 : 0;
  // Momentum per unit of hourly noise, over horizons that fit a 72-bar window.
  const score =
    (0.45 * ret6) / (vol * Math.sqrt(6)) +
    (0.35 * ret12) / (vol * Math.sqrt(12)) +
    (0.2 * emaGap) / (vol * 2);
  return { symbol, score, ret6, ret12, vol, aboveSlow: price >= t.emaSlow };
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = state.seq;
    const barIndex = seq - state.warmupBars; // scored bars elapsed (warmup excluded)

    // Fold this batch's bars into the indicators, in fixed symbol order.
    for (const symbol of ORDER) {
      const bar = batch.bars.find((b) => b.symbol === symbol);
      if (!bar) continue;
      const t = track(symbol);
      const close = Number(BigInt(bar.c));
      if (close <= 0) continue;
      t.closes.push(close);
      if (t.closes.length === 1) {
        t.emaFast = close;
        t.emaSlow = close;
      } else {
        t.emaFast += (2 / (FAST + 1)) * (close - t.emaFast);
        t.emaSlow += (2 / (SLOW + 1)) * (close - t.emaSlow);
      }
      const pos = state.positions.get(symbol);
      if (pos && pos.qty > 0n) t.peak = Math.max(t.peak, close);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const held = ORDER.filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n);
    const weightOf = (s: string): number =>
      Number(state.value(s, state.positions.get(s)?.qty ?? 0n)) / equity;

    const sellAll = (symbol: string) => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      const t = track(symbol);
      t.lastTradeBar = seq;
      t.cooldownUntil = seq + COOLDOWN_BARS;
      t.entryBar = -1;
      t.peak = 0;
    };

    // Drawdown brake: deep enough trouble means cash first, questions later.
    if (drawdown > 0.16 && held.length > 0) {
      for (const s of held) sellAll(s);
      brakeUntil = seq + 10;
      return orders;
    }
    if (seq < brakeUntil) return [];

    const signals = ORDER.map(signal).filter((s): s is Signal => s !== null);
    const breadth = median(signals.map((s) => s.ret12));
    // Longer anchor: a bounce inside a falling tape has strong 12h breadth
    // but a still-negative 24h breadth; a real rally has both. Only the
    // latter earns aggressive sizing below.
    const breadth24 = median(
      ORDER.filter((s) => track(s).closes.length >= 13).map((s) =>
        retOver(track(s), Math.min(24, track(s).closes.length - 1)),
      ),
    );
    const strongTape = breadth > 0.025 && breadth24 > 0;
    // In a falling tape demand a stronger individual trend; in a rising tape
    // join earlier so deployment keeps up with buy-and-hold.
    let entryBar = breadth > 0.01 ? 0.85 : breadth < -0.02 ? 2.0 : 1.35;
    // Long quiet stretches lower the bar so the trade minimum stays reachable.
    if (barIndex >= 30 && filledTrades < 4) entryBar = Math.min(entryBar, 0.5);
    if (barIndex >= 48 && filledTrades < 8) entryBar = Math.min(entryBar, 0.2);

    // Exits first: trailing stop, EMA break with negative momentum, or a
    // hard loss from the position's average cost.
    const exiting = new Set<string>();
    for (const symbol of held) {
      const t = track(symbol);
      const sig = signals.find((s) => s.symbol === symbol);
      const price = t.closes[t.closes.length - 1];
      const pos = state.positions.get(symbol)!;
      const value = Number(state.value(symbol, pos.qty));
      const pnl = pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;
      const trail = Math.min(0.038, Math.max(0.014, 2.1 * (sig?.vol ?? 0.008)));
      const age = t.entryBar >= 0 ? seq - t.entryBar : 99;
      const stopHit = t.peak > 0 && price < t.peak * (1 - trail);
      const trendDead = sig !== undefined && !sig.aboveSlow && sig.score < 0.3;
      if (pnl < -0.055 || (age >= MIN_HOLD_BARS && (stopHit || trendDead))) {
        sellAll(symbol);
        exiting.add(symbol);
      }
    }

    // Rank fresh candidates by score; fixed ORDER breaks exact ties.
    const candidates = signals
      .filter(
        (s) =>
          s.score >= entryBar &&
          s.ret6 > 0 &&
          (s.ret12 > 0 || breadth > 0.015) &&
          s.aboveSlow &&
          s.vol <= 0.028 &&
          seq >= track(s.symbol).cooldownUntil &&
          !exiting.has(s.symbol),
      )
      .sort((a, b) => b.score - a.score || ORDER.indexOf(a.symbol) - ORDER.indexOf(b.symbol));

    // Targets: keep qualifying holdings, add the strongest newcomers, at most
    // MAX_HOLD names. Deployment scales with how many names qualify so a
    // broad rally is met near-fully invested and a lone mover stays modest.
    const keep = held.filter((s) => !exiting.has(s));
    const chosen: Signal[] = [];
    for (const s of candidates) {
      if (chosen.length >= MAX_HOLD) break;
      if (keep.includes(s.symbol) || chosen.length + keep.filter((k) => !candidates.some((c) => c.symbol === k)).length < MAX_HOLD) {
        chosen.push(s);
      }
    }
    const names = new Set<string>([...keep, ...chosen.map((c) => c.symbol)]);
    const deploy = Math.min(MAX_DEPLOY, 0.25 + 0.17 * names.size) * (drawdown > 0.1 ? 0.55 : 1);
    const scoreOf = (s: string): number => Math.max(0.25, signals.find((x) => x.symbol === s)?.score ?? 0.25);
    const scoreSum = [...names].reduce((acc, s) => acc + scoreOf(s), 0);

    let cashLeft = Number(state.cash);
    for (const symbol of ORDER) {
      if (!names.has(symbol) || exiting.has(symbol)) continue;
      const t = track(symbol);
      const current = weightOf(symbol);
      // Pyramid: a fresh entry starts at scout size; only a position already
      // in profit may grow toward the full target. Bounce traps in a falling
      // tape therefore cost scout size, while real trends still get funded.
      // A broad, strong tape earns bigger scouts so deployment can keep pace
      // with buy-and-hold; a weak tape keeps scouts small.
      let cap = strongTape ? 0.17 : breadth > 0.01 && breadth24 > -0.01 ? 0.12 : 0.09;
      if (current > 0) {
        const pos = state.positions.get(symbol)!;
        const pnl = pos.cost > 0n ? Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1 : 0;
        cap = pnl > 0.015 ? MAX_WEIGHT : pnl > 0.004 ? 0.16 : pnl > 0 ? 0.13 : current;
      }
      const target = Math.min(cap, (deploy * scoreOf(symbol)) / Math.max(scoreSum, 1e-9));
      const diff = target - current;
      if (Math.abs(diff) < REBALANCE_BAND) continue;
      if (current > 0 && seq - t.lastTradeBar < MIN_HOLD_BARS) continue;
      if (diff > 0) {
        // Never average down into a falling position to restore its target
        // weight: adds need a live qualifying signal and a position in profit.
        if (current > 0) {
          const pos = state.positions.get(symbol)!;
          const pnl = pos.cost > 0n ? Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1 : 0;
          const sig = signals.find((x) => x.symbol === symbol);
          if (pnl <= 0.004 || !sig || sig.score < entryBar * 0.5) continue;
        }
        const room = Number(state.weightRoom(symbol));
        const spend = Math.min(diff * equity, cashLeft * 0.98, room);
        if (spend < 2_000_000) continue; // below $2: not worth the modelled cost
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        cashLeft -= spend;
        if (current === 0) {
          t.entryBar = seq;
          t.peak = t.closes[t.closes.length - 1] ?? 0;
        }
        t.lastTradeBar = seq;
      } else if (current > 0 && diff < -0.08) {
        const pos = state.positions.get(symbol)!;
        const frac = Math.min(1, -diff / current);
        const qty = (pos.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
        if (qty > 0n && Number(state.value(symbol, qty)) >= 2_000_000) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          t.lastTradeBar = seq;
        }
      }
    }

    // Minimum-trades insurance: late in the window with too few fills, run a
    // tiny two-bar rotation in SOL (deepest pool, calmest tape). Each round
    // trip costs roughly 0.15% of a 4% lot -- a few dollars at most -- which
    // is far cheaper than ranking below every qualifying entry.
    if (orders.length === 0 && barIndex >= 46 && filledTrades < 8) {
      const sol = state.positions.get('SOL');
      const solWeight = weightOf('SOL');
      if (rotationLeg === 1 && sol && sol.qty > 0n && solWeight <= 0.07) {
        orders.push({ side: 'sell', symbol: 'SOL', qty: sol.qty, max_slippage_bps: SLIPPAGE_BPS });
        rotationLeg = 0;
        track('SOL').lastTradeBar = seq;
      } else if (rotationLeg === 0 && solWeight === 0 && cashLeft > equity * 0.05) {
        const spend = Math.min(equity * 0.04, Number(state.weightRoom('SOL')));
        if (spend >= 2_000_000) {
          orders.push({
            side: 'buy',
            symbol: 'SOL',
            notional_quote_units: BigInt(Math.floor(spend)),
            max_slippage_bps: SLIPPAGE_BPS,
          });
          rotationLeg = 1;
          const t = track('SOL');
          t.entryBar = seq;
          t.peak = t.closes[t.closes.length - 1] ?? 0;
          t.lastTradeBar = seq;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
