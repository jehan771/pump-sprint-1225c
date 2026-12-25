// Selective pump.fun replay bot: capital preservation first.
//
// The board this was built for is mostly negative, so the edge sought here is
// not prediction but refusal: sit in cash unless a curve is already liquid,
// already has a broad set of recent buyers, is trending up over a medium
// window without having gone parabolic, and is not far below its recent peak.
// Positions are small (a fraction of the harness size cap), one shot per mint
// (which also spreads fills across many distinct coins), and exits are fast:
// fixed take-profit, fixed stop, a trailing exit once a move is underway, and
// a hard time stop so nothing rides a dying curve to the flatten.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// All state comes from the batch events and the account the harness reports.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (final, after local DEV iterations) ------------------------
// v1 (0.08 SOL, TP +18% / SL -9%, no attempt cap) lost -0.329 SOL over 114
// round trips on the dev window: fee bleed from trading too often. Tighter
// momentum (varA) and early-momentum (varC) were worse; dip-buying (varB/E)
// was worse per unit turnover. What helped, in order: capping total attempts
// (the guardrail needs 20 coins; beyond ~40 attempts each extra trade paid
// ~2.5% in round-trip fees for no measured edge), smaller size, and faster
// asymmetric exits (cut at -4.5%, let winners run to +40% / trailing). The
// uncapped twin lost -0.172 SOL over 114 round trips, so the cap is a fee
// budget, not a claim that early-window trades are better.
const MIN_REAL_SOL = 6; // curve must already hold this much real SOL
const MIN_TRADES = 40; // and have this much trade history
const MIN_AGE_SLOTS = 200; // and not be brand new
const RET_LOOKBACK = 40; // trades back for the trend measure
const RET_MIN = 0.08; // trend up at least this much over the lookback ...
const RET_MAX = 0.6; // ... but not parabolic
const MAX_DD_FROM_PEAK = 0.12; // price within this of the recent peak
const FLOW_WINDOW = 20; // recent trades for flow measures
const MIN_BUY_SHARE = 0.62; // share of recent volume that is buys
const MIN_BUYERS = 6; // distinct buyers in the flow window
const MIN_FLOW_SOL = 1.5; // recent volume floor, in SOL
const ORDER_SOL = 0.04; // target order size before the reserve cap
const CAP_FRACTION = 0.8; // stay under the harness 1%-of-reserve cap
const MIN_ORDER_SOL = 0.02; // below this the round trip is not worth fees
const MAX_ATTEMPTS = 40; // fee budget: enough for the 20-coin guardrail, no more
const TAKE_PROFIT = 0.4;
const STOP_LOSS = -0.045;
const TRAIL_ARM = 0.15; // trailing exit arms after this gain ...
const TRAIL_GIVEBACK = 0.08; // ... and fires on this fall from the peak
const MAX_HOLD_SLOTS = 1200; // ~8 minutes of slots, then out regardless
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 2000; // exits must fill; price protection is the stop

interface Tick {
  slot: number;
  price: number; // virtual quote per virtual token, scaled
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  ticks: Tick[];
  createdSlot: number | null;
  complete: boolean;
}

interface OpenTrade {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  selling: boolean;
}

const mints = new Map<string, MintInfo>();
const attempted = new Set<string>(); // one shot per mint, win or lose
const open = new Map<string, OpenTrade>();

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (m === undefined) {
    m = { ticks: [], createdSlot: null, complete: false };
    mints.set(mint, m);
  }
  return m;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale by 1e9 before dividing so small prices keep precision in a double.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1_000_000_000;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const m = info(e.mint);
      m.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const m = info(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) {
        m.ticks.push({
          slot: e.slot,
          price,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
        });
        if (m.ticks.length > 160) m.ticks.splice(0, m.ticks.length - 160);
      }
    } else {
      info(e.mint).complete = true;
    }
  }
  // A buy fill fixes the true entry slot; the decision price is close enough
  // for exit ratios, and cost_lamports in the account carries the fees.
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled' && !open.has(f.mint)) {
      const m = mints.get(f.mint);
      const last = m && m.ticks.length > 0 ? m.ticks[m.ticks.length - 1] : undefined;
      if (last) {
        open.set(f.mint, {
          entryPrice: last.price,
          peakPrice: last.price,
          entrySlot: f.slot,
          selling: false,
        });
      }
    }
    if (f.side === 'sell' && f.status !== 'filled') {
      const t = open.get(f.mint);
      if (t) t.selling = false; // retry the exit next batch
    }
  }
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const m = mints.get(mint);
    if (!m || m.ticks.length === 0) continue;
    const price = m.ticks[m.ticks.length - 1].price;
    let t = open.get(mint);
    if (t === undefined) {
      // Position we did not record (fill raced the tick history): anchor here.
      t = { entryPrice: price, peakPrice: price, entrySlot: batch.slot, selling: false };
      open.set(mint, t);
    }
    if (price > t.peakPrice) t.peakPrice = price;
    if (t.selling) continue;
    const gain = price / t.entryPrice - 1;
    const giveback = 1 - price / t.peakPrice;
    const peakGain = t.peakPrice / t.entryPrice - 1;
    const held = batch.slot - t.entrySlot;
    const shouldSell =
      m.complete ||
      gain >= TAKE_PROFIT ||
      gain <= STOP_LOSS ||
      (peakGain >= TRAIL_ARM && giveback >= TRAIL_GIVEBACK) ||
      held >= MAX_HOLD_SLOTS;
    if (shouldSell) {
      t.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  // Forget trades whose position is gone.
  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint)) open.delete(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  orderSol: number;
}

function candidates(state: BotState, batch: Batch): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, m] of mints) {
    if (attempted.has(mint) || m.complete || state.positions.has(mint)) continue;
    if (m.ticks.length < Math.max(MIN_TRADES, RET_LOOKBACK + 1)) continue;
    if (m.createdSlot !== null && batch.slot - m.createdSlot < MIN_AGE_SLOTS) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < MIN_REAL_SOL) continue;
    const last = m.ticks[m.ticks.length - 1];
    if (!last.isBuy) continue;
    if (batch.slot - last.slot > 30) continue; // stale: no live flow
    const ago = m.ticks[m.ticks.length - 1 - RET_LOOKBACK];
    const ret = last.price / ago.price - 1;
    if (ret < RET_MIN || ret > RET_MAX) continue;
    let peak = 0;
    for (let i = Math.max(0, m.ticks.length - 80); i < m.ticks.length; i++) {
      if (m.ticks[i].price > peak) peak = m.ticks[i].price;
    }
    if (peak <= 0 || 1 - last.price / peak > MAX_DD_FROM_PEAK) continue;
    let buySol = 0;
    let totalSol = 0;
    const buyers = new Set<string>();
    for (let i = m.ticks.length - FLOW_WINDOW; i < m.ticks.length; i++) {
      const t = m.ticks[i];
      totalSol += t.sol;
      if (t.isBuy) {
        buySol += t.sol;
        buyers.add(t.user);
      }
    }
    if (totalSol < MIN_FLOW_SOL) continue;
    const buyShare = totalSol > 0 ? buySol / totalSol : 0;
    if (buyShare < MIN_BUY_SHARE || buyers.size < MIN_BUYERS) continue;
    const capSol = (Number(state.maxBuyLamports(mint)) / 1e9) * CAP_FRACTION;
    const orderSol = Math.min(ORDER_SOL, capSol);
    if (orderSol < MIN_ORDER_SOL) continue;
    // Rank by flow quality, not raw momentum: broad buying on a liquid curve.
    const score = buyShare * 2 + Math.min(buyers.size, 15) / 15 + Math.min(ret, 0.4);
    out.push({ mint, score, orderSol });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    const orders = exits(state, batch);
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (attempted.size < MAX_ATTEMPTS && room > 0 && orders.length < maxOrders) {
      let freeCash = state.freeCashLamports();
      for (const c of candidates(state, batch)) {
        if (orders.length >= maxOrders) break;
        if (attempted.size > 0 && orders.filter((o) => o.side === 'buy').length >= room) break;
        const lamports = BigInt(Math.floor(c.orderSol * 1e9));
        if (lamports + state.txFeeLamports() > freeCash) continue;
        attempted.add(c.mint);
        freeCash -= lamports + state.txFeeLamports();
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }
    return orders.slice(0, maxOrders);
  },
});
