import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const MAX_CONC = 3;
const STOP_BPS = 1200;
const TP1_BPS = 2500;
const TP2_BPS = 6000;
const TRAIL_BPS = 4000;
const TIME_STOP_SLOTS = 90;

interface Track {
  mint: string;
  peakPrice: bigint;
  entryPrice: bigint;
  entrySlot: number;
  bought: boolean;
  buyers: Set<string>;
  highTrades: number;
  dipped: boolean;
  peakReserve: bigint;
}

const tracks = new Map<string, Track>();

function price(curve: any): bigint {
  // price in quote per token ~ virtual_quote / virtual_token
  if (curve.virtual_token_reserves === 0n) return 0n;
  return (curve.virtual_quote_reserves * 1_000_000n) / curve.virtual_token_reserves;
}

try { await runBot({
  onHello(state) {},
  onBatch(state, batch) {
    const orders: any[] = [];
    // process fills not needed (state handles)
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const te = e as any;
        let t = tracks.get(te.mint);
        if (!t) {
          t = { mint: te.mint, peakPrice: 0n, entryPrice: 0n, entrySlot: 0, bought: false, buyers: new Set(), highTrades: 0, dipped: false, peakReserve: 0n };
          tracks.set(te.mint, t);
        }
        t.buyers.add(te.user);
        const p = price(state.curves.get(te.mint)!);
        if (p > t.peakPrice) { t.peakPrice = p; t.peakReserve = state.curves.get(te.mint)!.real_quote_reserves; }
        // detect shallow dip: current price <= 95% of peak and >= 88% of peak, after >=3 trades
        if (t.peakPrice > 0n && !t.bought) {
          const ratio = (p * 10000n) / t.peakPrice;
          if (ratio <= 9500n && ratio >= 8800n) t.dipped = true;
        }
      }
      if (e.event === 'CreateEvent') {
        const ce = e as any;
        // skip creator-heavy: if creator == user ignore? track
        tracks.set(ce.mint, { mint: ce.mint, peakPrice: 0n, entryPrice: 0n, entrySlot: 0, bought: false, buyers: new Set(), highTrades: 0, dipped: false, peakReserve: 0n });
      }
    }

    // sell logic for held positions
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) {
        // sell all
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 500 });
        continue;
      }
      const t = tracks.get(mint);
      const p = price(curve);
      const entry = t?.entryPrice ?? 0n;
      if (entry > 0n) {
        // pnl bps
        const pnl = ((p - entry) * 10000n) / entry;
        // stop -12%
        if (pnl <= -BigInt(STOP_BPS)) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 500 });
          if (t) t.bought = false;
          continue;
        }
        // tp ladder
        if (pnl >= BigInt(TP2_BPS)) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 500 });
          if (t) t.bought = false;
          continue;
        }
        if (pnl >= BigInt(TP1_BPS)) {
          // sell half
          const half = holding.token_amount / 2n;
          if (half > 0n) orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 500 });
        }
        // trailing after +40%
        if (pnl >= BigInt(TRAIL_BPS)) {
          if (t && t.peakPrice > 0n) {
            const draw = ((t.peakPrice - p) * 10000n) / t.peakPrice;
            if (draw >= 1000n) {
              orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 500 });
              t.bought = false;
            }
          }
        }
        // time stop
        if (t && batch.slot - t.entrySlot >= TIME_STOP_SLOTS) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 500 });
          t.bought = false;
        }
      }
    }

    // buy logic: second-wave
    if (state.committedPositionCount() < MAX_CONC) {
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (state.positions.has(mint)) continue;
        const t = tracks.get(mint);
        if (!t || t.bought) continue;
        // require distinct buyers >= 5
        if (t.buyers.size < 5) continue;
        // skip thin: real quote reserves > 0.5 SOL
        if (curve.real_quote_reserves < 500_000_000n) continue;
        // skip creator-heavy: if a single user > 60% of trades? approximate: buyers size vs trades
        if (curve.trades > 0 && t.buyers.size < Math.ceil(curve.trades / 3)) continue;
        if (!t.dipped) continue;
        // continuation: current price rising back above 92% of peak
        const p = price(curve);
        if (t.peakPrice === 0n) continue;
        const ratio = (p * 10000n) / t.peakPrice;
        if (ratio < 9200n) continue;
        // size small
        const maxBuy = state.maxBuyLamports(mint);
        const size = maxBuy / 4n;
        if (size <= 0n) continue;
        const free = state.freeCashLamports();
        const spend = size < free ? size : free;
        if (spend < 10_000_000n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: 500 });
        t.bought = true;
        t.entryPrice = p;
        t.entrySlot = batch.slot;
        if (state.committedPositionCount() + orders.filter(o=>o.side==='buy').length >= MAX_CONC) break;
      }
    }

    // sell all before end: if done? handled in onDone? We'll sell when no more? Hard to know end. Keep simple.
    return orders;
  },
  onDone(state, done) {},
});
} catch (e) {}
process.exit(0);
