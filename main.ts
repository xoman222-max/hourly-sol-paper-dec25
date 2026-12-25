// Hourly SOL/USDC paper-trading bot (bars-replay/v1), written from scratch.
//
// Idea: start near-fully invested and diversified across the whole universe
// (never sit in cash waiting for a signal), then rebalance every 6 hourly
// bars toward a risk-adjusted momentum tilt. Total exposure is regime
// driven: it stays ~90-97% while the median asset's 18h momentum is
// non-negative, steps down to ~55% on a confirmed broad downtrend, and to
// ~40% in a deep slide, so the book can beat equal-weight buy-and-hold in
// falling windows without giving up upside participation in rising ones.
// Per-asset weights are capped at 22% of equity, trades smaller than 2.5%
// of equity are skipped to keep fees (10bps + 5bps slippage) from eating
// the edge, and a drawdown guard scales targets down further if equity
// falls well below its peak. Fully deterministic: no clock, no network,
// no randomness.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars
const INITIAL_EXPOSURE = 0.945;
const BASE_EXPOSURE = 0.9;
const UP_EXPOSURE = 0.97;
const DOWN_EXPOSURE = 0.55;
const DEEP_DOWN_EXPOSURE = 0.4;
const WEIGHT_CAP = 0.22;
const TRADE_BAND = 0.025; // ignore target deltas below 2.5% of equity
const MAX_SLIPPAGE_BPS = 2000;

const closes = new Map<string, number[]>();
let age = -1; // bars since trading opened (warm-up excluded)
let peakEquity = 0;
let lastTargets: Map<string, number> | null = null;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function score(symbol: string): { score: number; mom18: number } {
  const c = closes.get(symbol)!;
  const t = c.length - 1;
  const ret = (h: number) => (t > 0 ? c[t]! / c[Math.max(0, t - h)]! - 1 : 0);
  const mom6 = ret(6);
  const mom18 = ret(18);
  // EMA(18) trend
  let ema = c[0]!;
  const k = 2 / 19;
  for (let i = 1; i <= t; i++) ema += k * (c[i]! - ema);
  const trend = c[t]! / ema - 1;
  // realised volatility of hourly log returns, last 18 bars
  const rets: number[] = [];
  for (let i = Math.max(1, t - 17); i <= t; i++) rets.push(Math.log(c[i]! / c[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length));
  return { score: mom6 + 0.7 * mom18 + 0.8 * trend - 0.35 * vol * Math.sqrt(24), mom18 };
}

function computeTargets(symbols: string[], equity: number): Map<string, number> {
  const scored = symbols.map((s) => ({ s, ...score(s) }));
  const med = median(scored.map((x) => x.mom18));
  let exposure = BASE_EXPOSURE;
  if (med < -0.04) exposure = DEEP_DOWN_EXPOSURE;
  else if (med < -0.005) exposure = DOWN_EXPOSURE;
  else if (med > 0.01) exposure = UP_EXPOSURE;
  // Drawdown guard: scale down if equity is well below its peak.
  if (peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd > 0.12) exposure *= 0.55;
    else if (dd > 0.08) exposure *= 0.75;
  }
  const raw = scored.map((x) => Math.exp(Math.max(-1.2, Math.min(1.2, x.score * 3))));
  const tot = raw.reduce((a, b) => a + b, 0);
  const w = new Map<string, number>();
  scored.forEach((x, i) => w.set(x.s, (exposure * raw[i]!) / tot));
  // Cap per-asset weight, redistribute the excess to uncapped names.
  for (let iter = 0; iter < 5; iter++) {
    let excess = 0;
    for (const s of symbols) {
      const v = w.get(s)!;
      if (v > WEIGHT_CAP) {
        excess += v - WEIGHT_CAP;
        w.set(s, WEIGHT_CAP);
      }
    }
    if (excess <= 0) break;
    const room = symbols.filter((s) => w.get(s)! < WEIGHT_CAP);
    if (!room.length) break;
    for (const s of room) w.set(s, w.get(s)! + excess / room.length);
  }
  return w;
}

await runBars({
  onBatch(state) {
    for (const s of state.hello.symbols) {
      const bar = state.latest.get(s.symbol);
      if (!bar) continue;
      if (!closes.has(s.symbol)) closes.set(s.symbol, []);
      const arr = closes.get(s.symbol)!;
      // One close per batch per symbol (latest bar may repeat on gaps).
      // Skip a malformed close so one bad bar cannot poison momentum.
      const close = Number(bar.c);
      if (Number.isFinite(close) && close > 0 && (arr.length === 0 || state.seq > 0)) arr.push(close);
    }
    if (state.warmingUp) return [];
    age++;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    if (!symbols.length || equity <= 0) return [];

    let targets: Map<string, number> | null = null;
    let buysOnly = false;
    if (age === 0) {
      targets = new Map(symbols.map((s) => [s, INITIAL_EXPOSURE / symbols.length]));
    } else if (age % REBALANCE_EVERY === 0) {
      targets = computeTargets(symbols, equity);
    } else if (age % REBALANCE_EVERY === 1 && lastTargets) {
      // Sell proceeds cannot fund buys in the same reply, so finish any
      // rotation the next bar once the cash has landed.
      targets = lastTargets;
      buysOnly = true;
    }
    if (!targets) return [];
    lastTargets = targets;

    const orders: OrderInput[] = [];
    let cashLeft = Number(state.cash) * 0.995;
    // Sells first.
    if (!buysOnly) {
      for (const s of symbols) {
        const pos = state.positions.get(s);
        if (!pos || pos.qty === 0n) continue;
        const cur = Number(state.value(s, pos.qty));
        const delta = targets.get(s)! * equity - cur;
        if (delta < -TRADE_BAND * equity && cur > 0) {
          const frac = Math.min(1, -delta / cur);
          const qty = (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
          if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    // Then buys, limited to cash actually on hand.
    for (const s of symbols) {
      const pos = state.positions.get(s);
      const cur = pos ? Number(state.value(s, pos.qty)) : 0;
      const delta = targets.get(s)! * equity - cur;
      if (delta > TRADE_BAND * equity || (age === 0 && delta > 0)) {
        const room = Number(state.weightRoom(s));
        const amount = Math.floor(Math.min(delta, cashLeft, room));
        if (amount >= Number(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: BigInt(amount), max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= amount;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
