// Pump.fun 6H Paper Sprint — selective momentum / buy-flow continuation.
//
// Idea: most bonding-curve coins die; the ones worth a small paper position
// have already attracted real SOL, have a proven trade history, are trending
// up over their last 40 trades without being far off their peak, and show
// broad, fresh buy flow (many distinct buyers dominating recent volume).
// Entries are one-shot per mint and small, because round-trip fees
// (~125 bps per side plus a fixed tx fee) punish churn. Exits are mechanical:
// take-profit, stop-loss, a trailing giveback once meaningfully in profit,
// and a time stop so a stale position frees one of the five slots.
//
// Deterministic: no clock, no environment, no Math.random. Candidate order
// is a pure function of the batch (flow, then mint string).

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (final: small size, tight stop, capped attempts) ----
// DEV lesson from the aggressive v1 (0.08 SOL, TP +18%, SL -9%, uncapped):
// -0.297 SOL over 100 round trips, fees alone 0.214 SOL. Halving size,
// cutting losers at -4.5%, letting winners run to +40% / trailing, and
// capping attempts at 40 keeps the same entries but stops fee churn.
const SIZE_LAMPORTS = 40_000_000n; // 0.04 SOL per entry
const TAKE_PROFIT = 0.4; // +40%
const STOP_LOSS = -0.045; // -4.5%
const MAX_ATTEMPTS = 40;
const TRAIL_ARM = 0.15; // trailing arms at +15%
const TRAIL_GIVEBACK = 0.08; // exit after 8% giveback from peak value ratio
const TIME_STOP_SLOTS = 1200;

const MIN_REAL_RESERVE = 6n * LAMPORTS_PER_SOL; // >= 6 SOL real reserve
const MIN_TRADES = 40;
const MIN_AGE_SLOTS = 200;
const TREND_MIN = 0.08; // +8% over last 40 trades
const TREND_MAX = 0.6; // ... but no more than +60% (already extended)
const MAX_OFF_PEAK = 0.12; // within 12% of peak price
const FLOW_WINDOW = 20; // last 20 trades
const MIN_BUY_SHARE = 0.62; // >= 62% of recent volume from buys
const MIN_BUYERS = 6; // from >= 6 distinct buyers
// Net-flow floor, DEV-ablated: 1.5 -> -0.0506 SOL, 2.5 -> -0.0337 SOL,
// 3.5 -> -0.0957 SOL (all 37-38 round trips). 2.5 is the measured optimum.
const MIN_NET_FLOW_SOL = 2.5;
const FRESH_SLOTS = 5; // last trade must be this fresh
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000;

interface TradeRec {
  slot: number;
  price: number; // virtual_quote / virtual_token, scaled
  isBuy: boolean;
  user: string;
  sol: number; // quote amount in SOL
}

interface MintTrack {
  firstSlot: number;
  peakPrice: number;
  hist: TradeRec[];
}

interface PosTrack {
  entrySlot: number;
  entryPrice: number; // curve price at the buy decision; exits are price-based
  peakRatio: number; // best price / entryPrice seen
}

const tracks = new Map<string, MintTrack>();
const attempted = new Set<string>(); // one-shot per mint
const posTrack = new Map<string, PosTrack>();
let attempts = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale to keep float precision: quote lamports per 1e6 token units.
  return (Number(virtualQuote) / Number(virtualToken)) * 1e6;
}

function ingest(batch: Batch): Set<string> {
  const tradedNow = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!tracks.has(e.mint)) {
        tracks.set(e.mint, {
          firstSlot: e.slot,
          peakPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          hist: [],
        });
      }
    } else if (e.event === 'TradeEvent') {
      tradedNow.add(e.mint);
      let t = tracks.get(e.mint);
      if (!t) {
        t = { firstSlot: e.slot, peakPrice: 0, hist: [] };
        tracks.set(e.mint, t);
      }
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > t.peakPrice) t.peakPrice = price;
      const quote = e.quote_amount && e.quote_amount !== '0' ? e.quote_amount : e.sol_amount;
      t.hist.push({
        slot: e.slot,
        price,
        isBuy: e.is_buy,
        user: e.user,
        sol: Number(BigInt(quote)) / 1e9,
      });
      if (t.hist.length > 160) t.hist.splice(0, t.hist.length - 160);
    }
  }
  return tradedNow;
}

interface Candidate {
  mint: string;
  flow: number;
  trend: number;
  price: number;
}

function evaluate(state: BotState, batch: Batch, mint: string): Candidate | null {
  if (attempted.has(mint)) return null;
  if (state.positions.has(mint)) return null;
  const curve = state.curves.get(mint);
  const t = tracks.get(mint);
  if (!curve || !t || curve.complete) return null;
  if (curve.real_quote_reserves < MIN_REAL_RESERVE) return null;
  if (curve.trades < MIN_TRADES) return null;
  const born = curve.created_slot ?? t.firstSlot;
  if (batch.slot - born < MIN_AGE_SLOTS) return null;

  const hist = t.hist;
  if (hist.length < MIN_TRADES + 1) return null;
  const last = hist[hist.length - 1];
  if (!last.isBuy) return null;
  if (batch.slot - last.slot > FRESH_SLOTS) return null;

  const ref = hist[hist.length - 1 - 40];
  if (!ref || ref.price <= 0 || last.price <= 0) return null;
  const trend = last.price / ref.price - 1;
  if (trend < TREND_MIN || trend > TREND_MAX) return null;
  if (t.peakPrice > 0 && last.price < t.peakPrice * (1 - MAX_OFF_PEAK)) return null;

  const win = hist.slice(-FLOW_WINDOW);
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const r of win) {
    if (r.isBuy) {
      buyVol += r.sol;
      buyers.add(r.user);
    } else {
      sellVol += r.sol;
    }
  }
  const total = buyVol + sellVol;
  if (total <= 0) return null;
  if (buyVol / total < MIN_BUY_SHARE) return null;
  if (buyers.size < MIN_BUYERS) return null;
  const flow = buyVol - sellVol;
  if (flow < MIN_NET_FLOW_SOL) return null;

  return { mint, flow, trend, price: last.price };
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue; // harness closes completed curves
    if (pendingSell.has(mint)) continue;
    if (holding.cost_lamports === 0n) continue;

    const curPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let pt = posTrack.get(mint);
    if (!pt) {
      pt = { entrySlot: batch.slot, entryPrice: curPrice, peakRatio: 1 };
      posTrack.set(mint, pt);
    }
    if (pt.entryPrice <= 0) pt.entryPrice = curPrice;
    if (curPrice <= 0 || pt.entryPrice <= 0) continue;
    // Price-based exits: fees already punish churn, so the stop must measure
    // the curve's move from entry, not value/cost (which starts ~-3%).
    const ratio = curPrice / pt.entryPrice;
    if (ratio > pt.peakRatio) pt.peakRatio = ratio;
    const pnl = ratio - 1;

    const trailing =
      pt.peakRatio >= 1 + TRAIL_ARM && ratio <= pt.peakRatio * (1 - TRAIL_GIVEBACK);
    const timedOut = batch.slot - pt.entrySlot >= TIME_STOP_SLOTS;
    if (pnl >= TAKE_PROFIT || pnl <= STOP_LOSS || trailing || timedOut) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      posTrack.delete(mint);
    }
  }
  // Drop tracking for positions that disappeared (filled sells, completes).
  for (const mint of [...posTrack.keys()]) {
    if (!state.positions.has(mint)) posTrack.delete(mint);
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const tradedNow = ingest(batch);
    const orders = exitOrders(state, batch);

    if (attempts < MAX_ATTEMPTS) {
      const candidates: Candidate[] = [];
      for (const mint of tradedNow) {
        const c = evaluate(state, batch, mint);
        if (c) candidates.push(c);
      }
      // Deterministic ranking: strongest net flow first, mint as tie-break.
      candidates.sort((a, b) => b.flow - a.flow || (a.mint < b.mint ? -1 : 1));

      let slotsFree =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      // Positions we just decided to sell still occupy a slot until filled,
      // so they do not free room for a buy in this same batch.
      for (const c of candidates) {
        if (slotsFree <= 0 || attempts >= MAX_ATTEMPTS) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(c.mint); // 1% of real reserve
        let size = SIZE_LAMPORTS;
        if (size > cap) size = (cap * 99n) / 100n;
        if (size < 10_000_000n) continue; // below 0.01 SOL guardrail size
        if (size + state.txFeeLamports() > state.freeCashLamports()) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        attempted.add(c.mint);
        attempts += 1;
        slotsFree -= 1;
        if (!posTrack.has(c.mint)) {
          posTrack.set(c.mint, {
            entrySlot: batch.slot,
            entryPrice: c.price,
            peakRatio: 1,
          });
        }
      }
    }
    return orders;
  },
});
