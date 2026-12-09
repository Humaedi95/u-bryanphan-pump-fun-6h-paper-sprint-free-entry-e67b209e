// Pump.fun 6H Paper Sprint bot — early-liquidity scalp, written from scratch.
//
// Strategy, from first principles (and from measuring the dev dataset):
//  * The dev data shows that a new coin's price jumps in its first 1-2 slots
//    (the first trades are buys; the median coin is already +19% two slots
//    after creation). With the harness's 2-slot fill latency, any momentum
//    entry buys the top of that first jump, and the drift after entry is
//    down on average: every momentum, dip-buy, re-breakout and
//    hold-to-completion variant tested lost money on the dev window.
//  * So the bot takes the smallest, fastest edge available: buy a coin the
//    moment it first shows real liquidity (real SOL reserves crossing 2 SOL,
//    which only coins with genuine buying interest reach), in a small fixed
//    size, and scalp it: take profit at +10%, stop loss at -5%, and a time
//    exit after ~1000 slots (~7 min). Short holds keep the 5 position slots
//    recycling fast across many coins, which clears the 20-mint round-trip
//    bar with margin, and tight exits cap what any single dead coin can cost.
//  * One trade per mint, ever: a coin that was sold is never bought again.
//  * Fully deterministic: every decision derives from the event stream only.
//    No clock, no environment, no randomness. Map iteration is insertion
//    order and every sort has an explicit tie-break, so two runs produce
//    byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

/** Target buy size: 0.10 SOL (100_000_000 lamports). */
const BUY_SIZE_LAMPORTS = 100_000_000n;
/** Smallest buy worth placing: 0.01 SOL (the round-trip minimum). */
const MIN_BUY_LAMPORTS = 10_000_000n;
/** Cash kept in reserve when sizing buys (covers tx fees on pending orders). */
const CASH_RESERVE_LAMPORTS = 20_000_000n;
/** Max simultaneous open positions (harness cap is 5). */
const MAX_POSITIONS = 5;
/** Buy trigger: real SOL reserves first reaching this many lamports (2 SOL). */
const TRIGGER_REAL_LAMPORTS = 2_000_000_000n;
/** Only buy within this many slots of the trigger crossing. */
const TRIGGER_WINDOW_SLOTS = 500;
/** Take profit: sell everything when price reaches this multiple of entry. */
const TAKE_PROFIT = 1.1;
/** Stop loss: sell everything when price falls to this multiple of entry. */
const STOP_LOSS = 0.95;
/** Time exit: sell when a position is older than this many slots. */
const MAX_HOLD_SLOTS = 1000;
/** Slippage tolerance on every order (5%). */
const SLIPPAGE_BPS = 500;

// ------------------------------------------------------------------ state

interface Held {
  /** Volume-weighted entry price (SOL per token) from buy fills. */
  entryPrice: number;
  /** Slot of the first buy fill. */
  entrySlot: number;
  /** Tokens bought in total (for the weighted average). */
  tokens: bigint;
  /** SOL spent in total (for the weighted average). */
  spent: bigint;
}

/** Price of a curve in SOL per token from its virtual reserves. */
function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

const held = new Map<string, Held>();
/** Mints whose trade is finished: never buy them again. */
const doneMints = new Set<string>();
/** Slot a mint first crossed the real-reserve trigger (first-seen crossing). */
const crossedAt = new Map<string, number>();

// ------------------------------------------------------------------ batch processing

function applyEvents(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CompleteEvent') {
      held.delete(e.mint);
      doneMints.add(e.mint);
      crossedAt.delete(e.mint);
    }
  }
  // Note the first crossing of the liquidity trigger for every curve seen.
  for (const [mint, curve] of state.curves) {
    if (doneMints.has(mint) || crossedAt.has(mint)) continue;
    if (curve.real_quote_reserves >= TRIGGER_REAL_LAMPORTS) {
      crossedAt.set(mint, state.slot);
    }
  }
}

function applyFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      const tokens = BigInt(f.token_amount);
      const spent = BigInt(f.quote_lamports);
      if (tokens === 0n || spent === 0n) continue;
      const h = held.get(f.mint);
      if (h === undefined) {
        held.set(f.mint, {
          entryPrice: Number(spent) / Number(tokens),
          entrySlot: f.slot,
          tokens,
          spent,
        });
      } else {
        h.tokens += tokens;
        h.spent += spent;
        h.entryPrice = Number(h.spent) / Number(h.tokens);
      }
    } else {
      // A sell (or a harness close) resolved: drop the record when nothing
      // is held, and never trade this mint again.
      if (!state.positions.has(f.mint)) {
        held.delete(f.mint);
        doneMints.add(f.mint);
      }
    }
  }
  // Reconcile: any position the account shows that we have no record for
  // (should not happen in one run, but stay safe) gets seeded from its cost.
  for (const [mint, pos] of state.positions) {
    if (!held.has(mint)) {
      const entry = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (entry > 0) {
        held.set(mint, { entryPrice: entry, entrySlot: state.slot, tokens: pos.token_amount, spent: pos.cost_lamports });
      }
    }
  }
  // Drop records for mints no longer held and with no pending buy.
  for (const mint of [...held.keys()]) {
    if (state.positions.has(mint)) continue;
    let pendingBuy = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) {
        pendingBuy = true;
        break;
      }
    }
    if (!pendingBuy) held.delete(mint);
  }
}

// ------------------------------------------------------------------ decisions

function decideSells(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (h === undefined) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const age = state.slot - h.entrySlot;
    const takeProfit = price >= h.entryPrice * TAKE_PROFIT;
    const stopLoss = price <= h.entryPrice * STOP_LOSS;
    const timedOut = age >= MAX_HOLD_SLOTS;
    if (takeProfit || stopLoss || timedOut) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders;
}

function decideBuys(state: BotState, alreadyPlanned: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const openSlots = MAX_POSITIONS - state.committedPositionCount();
  if (openSlots <= 0) return orders;
  // Candidates: crossed the liquidity trigger recently, never traded, not
  // held, no buy pending. Earliest crossing first; mint breaks ties.
  const candidates: { mint: string; crossed: number }[] = [];
  for (const [mint, crossed] of crossedAt) {
    if (doneMints.has(mint)) continue;
    if (state.slot - crossed > TRIGGER_WINDOW_SLOTS) continue;
    if (state.positions.has(mint)) continue;
    if (held.has(mint)) continue;
    let pendingBuy = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) {
        pendingBuy = true;
        break;
      }
    }
    if (pendingBuy) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    candidates.push({ mint, crossed });
  }
  candidates.sort((a, b) => {
    if (a.crossed !== b.crossed) return a.crossed - b.crossed;
    return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
  });

  let plannedSpend = 0n;
  const txFee = state.txFeeLamports();
  for (const c of candidates) {
    if (orders.length + alreadyPlanned >= 16) break;
    if (orders.length >= openSlots) break;
    const cap = state.maxBuyLamports(c.mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const free = state.freeCashLamports() - plannedSpend - CASH_RESERVE_LAMPORTS;
    if (free < MIN_BUY_LAMPORTS) break;
    let size = BUY_SIZE_LAMPORTS;
    if (size > cap) size = cap;
    if (size > free) size = free;
    if (size < MIN_BUY_LAMPORTS) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
    plannedSpend += size + txFee;
  }
  return orders;
}

// ------------------------------------------------------------------ run

await runBot({
  onBatch(state, batch) {
    applyEvents(state, batch);
    applyFills(state, batch);
    const sells = decideSells(state);
    const buys = decideBuys(state, sells.length);
    return [...sells, ...buys];
  },
});
