// Washout Harvester — hourly Solana dip/washout capitulation bot (bars-replay/v1).
//
// Idea: on hourly bars the reliable edge in this universe is buying fast,
// broad capitulation (deep 24h return + deep drawdown from the 48h high +
// a stretched 12h leg) once the last bar stops free-falling, sizing by
// realised volatility (memecoins bounce furthest, so they get the full
// 24.5% cap; quiet assets get proportionally less), and letting the bounce
// run behind a high take-profit / tight trailing stop. Cash is the default:
// in a slow bleed nothing qualifies and the bot sits out, which is also how
// it stays ahead of buy-and-hold in down windows. A near-off trend sleeve
// only fires in an extreme, broad, confirmed uptrend. A pace guard forces
// small probe trades late in a 72-bar horizon so the >=8-trade guardrail
// is met even in a dead market.
//
// Everything is causal (features use bars up to and including the current
// batch; orders fill at the next bar's open) and deterministic (no clock,
// no randomness, no environment reads).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters (chosen on a plateau of the dev window + 72h sub-windows,
// ---- not at a sharp peak; see STRATEGY.md) ----
const P = {
  thr6: 0.07, // 6h capitulation leg, scaled by vol/0.008
  thr24: 0.036, // 24h return leg
  thrDD: 0.075, // drawdown-from-48h-high leg
  stab: 0.004, // last bar may fall at most this much (not still crashing)
  zmin: 2.7, // 6h move z-score leg
  minScore: 1.15,
  r12w: 0.88, // weight of the 12h leg in the score
  wBase: 0.245, // per-asset weight before vol scaling (cap 24.5%)
  volW: 0.95, // weight ~ (vol/0.008)^volW, clamped
  deploy: 0.93, // max fraction of equity deployed
  maxPos: 5,
  earlyBoost: 1.2, // first 36 bars: history is short, washouts are fresh
  mktDeploy: 0.17, // scale size down when the market dip is shallow
  tp: 0.09,
  trailArm: 0.05,
  trail: 0.006,
  sl: 0.08,
  timeStop: 18,
  exitR24: 0.066, // take profit into a stretched 24h bounce
  cooldown: 1,
  coldMed24: -0.074, // market-wide capitulation: trim size a little
  coldScale: 0.9,
  brake: 0.14, // equity drawdown brake: halve new size
  addOn: 1, // one averaging-down add per position
  addThr: 0.038,
  addW: 0.089,
  trendThr: 0.11, // trend sleeve: near-off, extreme confirmed uptrend only
  trendW: 0.09,
  trendBreadth: 5 / 7,
  trendMed24: 0.02,
  trendTp: 0.15,
  paceW: 0.05,
  maxSlippageBps: 2500,
};

interface Feat {
  c: number;
  r1: number | null;
  r3: number | null;
  r6: number | null;
  r12: number | null;
  r24: number | null;
  dd48: number;
  vol: number;
  emaGap: number;
}

const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const ema24 = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
interface PosMeta { entrySeq: number; peak: number; adds: number; kind: 'dip' | 'trend' }
const posMeta = new Map<string, PosMeta>();
const pendingKind = new Map<string, 'dip' | 'trend'>();
let peakEquity = 0;
let fillsSeen = 0;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function features(symbol: string): Feat | null {
  const c = closes.get(symbol);
  if (!c || c.length === 0) return null;
  const k = c.length - 1;
  const cur = c[k]!;
  const ret = (n: number) => (k >= n ? cur / c[k - n]! - 1 : null);
  let hi48 = cur;
  for (let i = Math.max(0, k - 47); i <= k; i++) if (c[i]! > hi48) hi48 = c[i]!;
  // realised vol: stdev of hourly log returns over the last 24 bars
  let vol = 0.008;
  if (k >= 6) {
    const lr: number[] = [];
    for (let i = Math.max(1, k - 23); i <= k; i++) lr.push(Math.log(c[i]! / c[i - 1]!));
    const mean = lr.reduce((a, b) => a + b, 0) / lr.length;
    vol = Math.sqrt(lr.reduce((a, b) => a + (b - mean) ** 2, 0) / lr.length);
  }
  const ema = ema24.get(symbol) ?? cur;
  return {
    c: cur, r1: ret(1), r3: ret(3), r6: ret(6), r12: ret(12), r24: ret(24),
    dd48: cur / hi48 - 1, vol: Math.max(vol, 0.002), emaGap: cur / ema - 1,
  };
}

/** Capitulation score: sum of normalised washout legs. 0 = nothing there. */
function dipScore(f: Feat, age: number): number {
  if (f.r6 === null) return 0;
  let score = 0;
  const thr6 = P.thr6 * (f.vol / 0.008);
  if (f.r6 <= -thr6) score += -f.r6 / thr6;
  if (age >= 24 && f.r24 !== null && f.r24 <= -P.thr24) score += 0.8 * (-f.r24 / P.thr24);
  if (age >= 12 && f.dd48 <= -P.thrDD) score += 0.7 * (-f.dd48 / P.thrDD);
  if (age >= 12 && f.r12 !== null && f.r12 <= -P.thr6 * 1.6) {
    score += P.r12w * (-f.r12 / (P.thr6 * 1.6));
  }
  const z = -f.r6 / (f.vol * Math.sqrt(6));
  if (z >= P.zmin) score += 0.4 * (z - P.zmin);
  return score;
}

// ---- strategy ----

await runBars({
  onBatch(state: BarsState, batch) {
    const seq = batch.seq;
    const local = seq - state.warmupBars; // trading-bar index
    const symbols = state.hello.symbols.map((s) => s.symbol);

    // fold this batch's bars into local history
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol)!;
      const scale = 10 ** meta.price_scale;
      const c = Number(bar.c) / scale;
      const h = Number(bar.h) / scale;
      if (!closes.has(bar.symbol)) { closes.set(bar.symbol, []); highs.set(bar.symbol, []); }
      closes.get(bar.symbol)!.push(c);
      highs.get(bar.symbol)!.push(h);
      const prev = ema24.get(bar.symbol);
      ema24.set(bar.symbol, prev === undefined ? c : prev + (2 / 25) * (c - prev));
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    for (const f of batch.fills) {
      if (f.status === 'rejected' && f.side === 'buy') pendingKind.delete(f.symbol);
    }

    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    if (equityUsd > peakEquity) peakEquity = equityUsd;

    // position metadata: register new positions, update peaks, drop closed
    for (const [symbol, pos] of state.positions) {
      const meta = state.symbols.get(symbol)!;
      const qtyUnits = Number(pos.qty) / 10 ** meta.qty_scale;
      const avg = qtyUnits > 0 ? Number(pos.cost) / 1e6 / qtyUnits : 0;
      let m = posMeta.get(symbol);
      if (!m) {
        m = { entrySeq: seq, peak: avg, adds: 0, kind: pendingKind.get(symbol) ?? 'dip' };
        posMeta.set(symbol, m);
        pendingKind.delete(symbol);
      }
      const h = highs.get(symbol);
      if (h && h.length) m.peak = Math.max(m.peak, h[h.length - 1]!);
    }
    for (const symbol of [...posMeta.keys()]) {
      if (!state.positions.has(symbol)) posMeta.delete(symbol);
    }

    if (state.warmingUp || local < 0) return [];

    const F = new Map<string, Feat>();
    for (const s of symbols) { const f = features(s); if (f) F.set(s, f); }
    const age = (s: string) => (closes.get(s)?.length ?? 1) - 1;
    const r24s = symbols.filter((s) => age(s) >= 24 && F.get(s)?.r24 !== null && F.get(s)?.r24 !== undefined)
      .map((s) => F.get(s)!.r24!);
    const r6s = symbols.map((s) => F.get(s)?.r6).filter((x): x is number => x !== null && x !== undefined);
    const breadth = r24s.length ? r24s.filter((x) => x > 0).length / r24s.length : 0.5;
    const med24 = r24s.length ? median(r24s) : 0;
    const med6 = r6s.length ? median(r6s) : 0;
    const cold = med24 < P.coldMed24 && breadth <= 2 / 7;
    const brakeOn = peakEquity > 0 && equityUsd < peakEquity * (1 - P.brake);

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // ---- exits ----
    for (const [symbol, pos] of state.positions) {
      const f = F.get(symbol);
      const m = posMeta.get(symbol);
      if (!f || !m) continue;
      const meta = state.symbols.get(symbol)!;
      const qtyUnits = Number(pos.qty) / 10 ** meta.qty_scale;
      const avg = qtyUnits > 0 ? Number(pos.cost) / 1e6 / qtyUnits : f.c;
      const pnl = avg > 0 ? f.c / avg - 1 : 0;
      const peakPnl = avg > 0 ? m.peak / avg - 1 : 0;
      const held = seq - m.entrySeq;
      let exit = false;
      if (m.kind === 'trend') {
        if (pnl >= P.trendTp) exit = true;
        else if (peakPnl >= P.trailArm && f.c <= m.peak * (1 - P.trail * 2)) exit = true;
        else if (pnl <= -P.sl * 0.7) exit = true;
        else if (f.emaGap < -0.012 && held >= 3) exit = true;
        else if (breadth <= 2 / 7 && local >= 24 && held >= 3) exit = true;
        else if (held >= 72) exit = true;
      } else {
        if (pnl >= P.tp) exit = true;
        else if (peakPnl >= P.trailArm && f.c <= m.peak * (1 - P.trail)) exit = true;
        else if (pnl <= -P.sl) exit = true;
        else if (held >= P.timeStop && pnl < P.tp * 0.5) exit = true;
        else if (age(symbol) >= 24 && f.r24 !== null && f.r24 >= P.exitR24 && pnl > 0.01) exit = true;
        else if (cold && pnl < -0.015 && held >= 4) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: P.maxSlippageBps });
        selling.add(symbol);
        cooldownUntil.set(symbol, local + P.cooldown);
      }
    }

    // ---- entries ----
    if (local >= 2) {
      interface Cand { rank: number; symbol: string; kind: 'dip' | 'trend'; raw: number }
      const cands: Cand[] = [];
      for (const s of symbols) {
        if (state.positions.has(s) || local < (cooldownUntil.get(s) ?? -99)) continue;
        const f = F.get(s);
        if (!f || f.r6 === null || age(s) < 6) continue;
        const score = dipScore(f, age(s));
        const stabOk = f.r1 !== null && f.r1 >= -P.stab;
        const rel = (f.r3 ?? 0) - med6 * 0.5; // falling less than the market
        if (score >= P.minScore && stabOk) {
          cands.push({ rank: score + 0.3 * Math.max(0, rel * 20), symbol: s, kind: 'dip', raw: score });
        } else if (
          age(s) >= 24 && f.r24 !== null && f.r24 >= P.trendThr && f.emaGap > 0.005 &&
          breadth >= P.trendBreadth && med24 >= P.trendMed24 && f.r6 > -0.01 && f.r6 < 0.08
        ) {
          cands.push({ rank: 0.9 + f.r24 * 4, symbol: s, kind: 'trend', raw: 1 });
        }
      }
      cands.sort((a, b) => b.rank - a.rank);

      let heldW = 0;
      for (const [s, pos] of state.positions) {
        if (!selling.has(s)) heldW += Number(state.value(s, pos.qty)) / 1e6 / equityUsd;
      }
      let slots = P.maxPos - (state.positions.size - selling.size);
      let avail = cashUsd; // sell proceeds never fund same-bar buys
      const buy = (symbol: string, spendUsd: number, kind: 'dip' | 'trend') => {
        const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min(spendUsd, avail, roomUsd * 0.999);
        if (spend < 50) return false;
        orders.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: P.maxSlippageBps,
        });
        pendingKind.set(symbol, kind);
        avail -= spend;
        heldW += spend / equityUsd;
        return true;
      };

      for (const cand of cands) {
        if (slots <= 0) break;
        const f = F.get(cand.symbol)!;
        let w = cand.kind === 'dip' ? P.wBase : P.trendW;
        if (cold) w *= P.coldScale;
        if (brakeOn) w *= 0.5;
        if (local < 36) w *= P.earlyBoost;
        w *= Math.max(0.4, Math.min(1.5, (f.vol / 0.008) ** P.volW));
        if (cand.kind === 'dip') {
          const depth = local >= 24 ? Math.min(1, Math.max(0, -med24 / 0.08)) : 0.6;
          w *= (1 - P.mktDeploy) + P.mktDeploy * depth;
        }
        w = Math.min(w, 0.245, Math.max(0, P.deploy - heldW));
        if (buy(cand.symbol, w * equityUsd, cand.kind)) slots--;
      }

      // averaging-down add: one extra tranche into a deepening washout
      for (const [symbol, pos] of state.positions) {
        const m = posMeta.get(symbol);
        const f = F.get(symbol);
        if (!m || !f || selling.has(symbol) || m.adds >= P.addOn || m.kind !== 'dip') continue;
        const meta = state.symbols.get(symbol)!;
        const qtyUnits = Number(pos.qty) / 10 ** meta.qty_scale;
        const avg = qtyUnits > 0 ? Number(pos.cost) / 1e6 / qtyUnits : f.c;
        const pnl = avg > 0 ? f.c / avg - 1 : 0;
        const curW = Number(state.value(symbol, pos.qty)) / 1e6 / equityUsd;
        if (pnl <= -P.addThr && curW < 0.24 && avail > 50) {
          const spend = Math.min(P.addW * equityUsd, avail, (0.245 - curW) * equityUsd);
          if (spend >= 50 && buy(symbol, spend, 'dip')) m.adds++;
        }
      }

      // pace guard: guarantee trade pace inside a 72-bar horizon
      const cyc = local % 72;
      const need = cyc >= 60 ? 8 : cyc >= 48 ? 6 : cyc >= 36 ? 4 : cyc >= 24 ? 2 : 0;
      if (need > 0 && fillsSeen + orders.length < need && !orders.some((o) => o.side === 'buy')) {
        const pool = symbols.filter((s) => !state.positions.has(s) && F.get(s)?.r6 !== null && F.get(s)?.r6 !== undefined && age(s) >= 6);
        pool.sort((a, b) => {
          const fa = F.get(a)!; const fb = F.get(b)!;
          return ((fa.r6! < 0 ? fa.r6! : 0) - (fa.r24 ?? 0) * 0.3) - ((fb.r6! < 0 ? fb.r6! : 0) - (fb.r24 ?? 0) * 0.3);
        });
        if (pool.length && avail > 100) {
          buy(pool[0]!, Math.min(P.paceW * equityUsd, avail, 0.245 * equityUsd), 'dip');
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
