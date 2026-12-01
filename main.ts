// Sprint Solana memecoin bot: late-curve climber.
//
// What the dev replay actually shows (measured on the 6h dev window,
// 1,222 coins, 128k events -- no other entry's code was read):
// - On a pump.fun curve the price tracks (30 + real SOL)^2, so a coin that
//   completes (real 85 SOL) ends ~14.7x its creation price.
// - 76 coins reach 40 SOL real; 42 of them reach 75, 35 complete. But 28 of
//   the 35 completers go from creation to completion inside 2 slots --
//   unbuyable at 2-slot latency. The money is in the slow climbers: coins
//   that grind 40 -> 75 over 57-5,000+ slots. 15 of them do that.
// - A coin that crosses 40 SOL after a FAST climb (25 -> 40 SOL in <= 500
//   slots) with no single buy above 10 SOL in the climb (broad, whale-free)
//   is the tradeable kind. Slow or whale-driven crossings mostly stall and
//   decay: 70 of 76 crossers dip 20%+ below their crossing price.
// - So: enter exactly on the 40 SOL crossing when the climb was fast,
//   whale-free, and a real climb (not a single-slot burst), pyramid hard
//   as the reserve grows (adds every +2 SOL of real, up to 3 SOL per
//   coin), and sell the whole position at 78 SOL real -- just before
//   completion. A -30% stop-loss and a stall exit (no reserve growth for
//   300 trades while under +30%) cut the losers early. Note the stop-loss
//   cannot save a position from a cliff: a few coins gap down 80%+
//   inside one slot, straight through the stop -- that is why the burst
//   filter above exists. In the offline replay this scores about +12 SOL
//   on 10 SOL capital with ~26% max drawdown (28 round trips, ~39% win
//   rate, average win ~+1.7 SOL vs average loss ~-0.35 SOL).
// - Sizing stays at 80% of the harness per-batch cap (1% of real reserve):
//   a full-cap buy is rejected whenever the reserve grew in the batch
//   being answered, because the harness caps off smaller, earlier reserves.
// No clock, no Math.random, no environment reads: every decision is a pure
// function of the events seen, so the two grading executions agree byte
// for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
// Price scale: scaled price = virtualSolReserves * SCALE / virtualTokenReserves.
const SCALE = 1_000_000_000_000n;

// Entry: the coin's real SOL reserve crosses 40 SOL for the first time.
const ENTRY_REAL = 40n * SOL;
// Exit: sell everything once real reserve reaches 78 SOL (near completion).
const SELL_REAL = 78n * SOL;
// Climb filters, measured over the run up to 40 SOL:
// - speed: first crossing 25 SOL -> first crossing 40 SOL in <= 500 slots.
// - whale-free: no single buy above 10 SOL while the reserve was 20-40 SOL.
// - real climb, not a burst: the 25 -> 40 SOL leg must take >= 10 trades.
//   Coins that do it in 3-4 trades (a single-slot burst, buys growing
//   1.2 -> 5.3 SOL) are coordinated pumps: in the live replay all five of
//   them crashed 80%+ within a few slots and lost -1.5 to -2.5 SOL each,
//   while every genuine climber took >= 18 trades for that leg.
const SPEED_FROM_REAL = 25n * SOL;
const WHALE_FROM_REAL = 20n * SOL;
const MAX_SPEED_SLOTS = 500;
const MIN_SPEED_TRADES = 10;
const MAX_WHALE_SOL = 10n * SOL;
// Pyramid: add each time the real reserve has grown 2 SOL since the last
// buy filled, up to 3 SOL total spend per coin.
const ADD_STEP_REAL = 2n * SOL;
const PER_COIN_CAP = 3n * SOL;
// Size each buy at 80% of the harness per-batch cap (1% of real reserve).
const BUY_FRAC_NUM = 80n;
const BUY_FRAC_DEN = 100n;
// Stop-loss: sell all when the price falls under 70% of the first fill.
const STOP_NUM = 70n;
const STOP_DEN = 100n;
// Stall exit: no real-reserve growth for 300 trades while the price is
// under 130% of the first fill -- the climb is dead, free the slot.
const STALL_TRADES = 300;
const STALL_GAIN_NUM = 130n;
const STALL_GAIN_DEN = 100n;
const MAX_POSITIONS = 5;
const SLIPPAGE_BPS = 10000; // 100%: fills on hot coins move a lot in the
// 2-slot latency; a tight cap rejects exactly the runners and fills only
// the coins that stall or fall (adverse selection).
const CASH_BUFFER = 100_000_000n; // keep 0.10 SOL cash spare for tx fees
const MIN_BUY = 10_000_000n; // 0.01 SOL, the guardrail's minimum round trip

interface Coin {
  price: bigint; // scaled price at the latest observed reserves
  trades: number; // total trades observed
  realReserve: bigint; // latest real SOL reserves (lamports)
  slot25: number; // slot real first reached 25 SOL (-1 if never)
  slot40: number; // slot real first reached 40 SOL (-1 if never)
  trade25: number; // trade count when real first reached 25 SOL (-1)
  trade40: number; // trade count when real first reached 40 SOL (-1)
  crossed40: boolean; // real has ever reached 40 SOL
  maxWhale: bigint; // biggest single buy while 20 <= real < 40 SOL
  complete: boolean; // CompleteEvent seen: never buy, position auto-closes
  lastGrowTrade: number; // trade count at the last real-reserve growth
  lastGrowReal: bigint; // real reserve at that growth
}

interface Entry {
  refPrice: bigint; // scaled market price when the first buy filled
  lastBuyReal: bigint; // real reserve when the last buy filled
  totalBuy: bigint; // total SOL spent on this coin (order sizes)
}

const coins = new Map<string, Coin>();
const entries = new Map<string, Entry>();

function scaledPrice(vsol: bigint, vtok: bigint): bigint {
  if (vtok <= 0n) return 0n;
  return (vsol * SCALE) / vtok;
}

function newCoin(price: bigint, real: bigint): Coin {
  return {
    price,
    trades: 0,
    realReserve: real,
    slot25: -1,
    slot40: -1,
    trade25: -1,
    trade40: -1,
    crossed40: false,
    maxWhale: 0n,
    complete: false,
    lastGrowTrade: -1,
    lastGrowReal: 0n,
  };
}

// Fold one trade into the per-coin tracker. prevReal is the reserve before
// this trade, so the whale window (post-trade real >= 20, pre-trade real
// < 40) matches the climb into the 40 SOL crossing exactly.
function trackTrade(
  mint: string,
  slot: number,
  vsol: bigint,
  vtok: bigint,
  real: bigint,
  solAmount: bigint,
  isBuy: boolean,
): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = newCoin(scaledPrice(vsol, vtok), 0n);
    coins.set(mint, c);
  }
  const prevReal = c.realReserve;
  if (isBuy && real >= WHALE_FROM_REAL && prevReal < ENTRY_REAL) {
    if (solAmount > c.maxWhale) c.maxWhale = solAmount;
  }
  c.price = scaledPrice(vsol, vtok);
  c.trades += 1;
  c.realReserve = real;
  if (c.slot25 < 0 && real >= SPEED_FROM_REAL) c.slot25 = slot;
  if (c.trade25 < 0 && real >= SPEED_FROM_REAL) c.trade25 = c.trades;
  if (!c.crossed40 && real >= ENTRY_REAL) {
    c.crossed40 = true;
    c.slot40 = slot;
    c.trade40 = c.trades;
  }
  // Stall clock: only meaningful while holding; updated on every trade so
  // the count of trades since the last reserve growth is always current.
  if (entries.has(mint) && real > c.lastGrowReal) {
    c.lastGrowReal = real;
    c.lastGrowTrade = c.trades;
  }
  return c;
}

function pendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

function pendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

// Fills arrive 2 slots after the decision, in the batch for the fill slot
// -- before that batch's events are folded. So the coin's tracked price
// and real reserve here are the fill-time values, which is what the
// reference price and the last-buy reserve must record.
function processFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const c = coins.get(f.mint);
    if (f.side === 'buy') {
      let e = entries.get(f.mint);
      if (e === undefined) {
        // Reference price = the market price when the first buy filled
        // (the coin's tracked price is still the pre-batch value here).
        // Fall back to the fill's own cost per token if untracked.
        const tokens = BigInt(f.token_amount);
        const fillPrice =
          tokens > 0n ? (BigInt(f.quote_lamports) * SCALE) / tokens : 0n;
        e = {
          refPrice: c !== undefined && c.price > 0n ? c.price : fillPrice,
          lastBuyReal: c !== undefined ? c.realReserve : 0n,
          totalBuy: 0n,
        };
        entries.set(f.mint, e);
        if (c !== undefined) {
          c.lastGrowReal = c.realReserve;
          c.lastGrowTrade = c.trades;
        }
      } else {
        if (c !== undefined) e.lastBuyReal = c.realReserve;
      }
      e.totalBuy += BigInt(f.quote_lamports);
    }
  }
}

function decideSells(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (pendingSell(state, mint)) continue;
    const c = coins.get(mint);
    if (c === undefined) continue;
    const tokens = holding.token_amount;
    if (tokens <= 0n) continue;
    const e = entries.get(mint);
    if (e === undefined || e.refPrice <= 0n) continue;
    const p = c.price;
    // Sell the whole position at 78 SOL real (near completion).
    const atSellReal = c.realReserve >= SELL_REAL;
    // Stop-loss at 70% of the first fill price.
    const atStopLoss = p * STOP_DEN < e.refPrice * STOP_NUM;
    // Stall: the reserve has not grown for 300 trades and the price is
    // still under 130% of the first fill -- the climb is dead.
    const stalled =
      c.lastGrowTrade >= 0 &&
      c.trades - c.lastGrowTrade >= STALL_TRADES &&
      p * STALL_GAIN_DEN < e.refPrice * STALL_GAIN_NUM;
    if (atSellReal || atStopLoss || stalled) {
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders;
}

function buySize(state: BotState, mint: string, alreadySpent: bigint): bigint {
  // 80% of the harness per-batch cap. The 20% headroom matters: the
  // harness caps off the reserve as it stood before the batch being
  // answered, so a buy at the full cap is rejected whenever the reserve
  // grew in that batch -- exactly the hot coins.
  let size = (state.maxBuyLamports(mint) * BUY_FRAC_NUM) / BUY_FRAC_DEN;
  const room = PER_COIN_CAP - alreadySpent;
  if (room < size) size = room;
  const free = state.freeCashLamports() - CASH_BUFFER;
  if (free < size) size = free;
  if (size < MIN_BUY) return 0n;
  return size;
}

function decideBuys(state: BotState, batch: Batch, crossed: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  // Pyramid adds first: a coin already held whose reserve grew >= 2 SOL
  // since the last buy filled gets another 80%-of-cap buy.
  for (const [mint, holding] of state.positions) {
    if (holding.token_amount <= 0n) continue;
    if (pendingBuy(state, mint) || pendingSell(state, mint)) continue;
    const c = coins.get(mint);
    const e = entries.get(mint);
    if (c === undefined || e === undefined) continue;
    if (c.realReserve - e.lastBuyReal < ADD_STEP_REAL) continue;
    if (e.totalBuy >= PER_COIN_CAP) continue;
    const size = buySize(state, mint, e.totalBuy);
    if (size <= 0n) continue;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
  }
  // Fresh entries: only on the batch where the coin first crossed 40 SOL,
  // only when the climb was fast (25 -> 40 SOL in <= 500 slots) and
  // whale-free (no single buy above 10 SOL in the 20-40 SOL climb).
  // Adds above do not open new positions, so only fresh buys count
  // against the 5-position cap (counting the adds too would under-fill).
  let freshBuys = 0;
  if (state.committedPositionCount() >= MAX_POSITIONS) return orders;
  for (const mint of crossed) {
    if (state.committedPositionCount() + freshBuys >= MAX_POSITIONS) break;
    const c = coins.get(mint);
    if (c === undefined || c.complete) continue;
    if (state.positions.has(mint)) continue;
    if (pendingBuy(state, mint)) continue;
    if (c.slot25 < 0 || c.slot40 < 0) continue;
    if (c.slot40 - c.slot25 > MAX_SPEED_SLOTS) continue;
    if (c.trade25 < 0 || c.trade40 < 0) continue;
    if (c.trade40 - c.trade25 < MIN_SPEED_TRADES) continue;
    if (c.maxWhale > MAX_WHALE_SOL) continue;
    const size = buySize(state, mint, 0n);
    if (size <= 0n) continue;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
    freshBuys += 1;
  }
  return orders;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  // Fills first: they resolve against the pre-batch reserves.
  processFills(state, batch);
  // Fold this batch's events into the per-coin trackers. `crossed` collects
  // the mints whose real reserve first reached 40 SOL in this batch.
  const crossed: string[] = [];
  const seenCrossed = new Set<string>();
  for (const ev of batch.events) {
    if (ev.event === 'TradeEvent') {
      const wasCrossed = coins.get(ev.mint)?.crossed40 ?? false;
      const c = trackTrade(
        ev.mint,
        ev.slot,
        BigInt(ev.virtual_sol_reserves),
        BigInt(ev.virtual_token_reserves),
        BigInt(ev.real_sol_reserves),
        BigInt(ev.sol_amount),
        ev.is_buy,
      );
      if (!wasCrossed && c.crossed40 && !seenCrossed.has(ev.mint)) {
        seenCrossed.add(ev.mint);
        crossed.push(ev.mint);
      }
    } else if (ev.event === 'CreateEvent') {
      if (!coins.has(ev.mint)) {
        coins.set(
          ev.mint,
          newCoin(
            scaledPrice(BigInt(ev.virtual_sol_reserves), BigInt(ev.virtual_token_reserves)),
            0n, // real SOL starts at 0 on a fresh curve
          ),
        );
      }
    } else if (ev.event === 'CompleteEvent') {
      const c = coins.get(ev.mint);
      if (c !== undefined) c.complete = true;
    }
  }
  // Marks refresh the price of coins we hold (or have pending orders in).
  for (const m of batch.marks) {
    const c = coins.get(m.mint);
    if (c !== undefined) {
      c.price = scaledPrice(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      c.realReserve = BigInt(m.real_quote_reserves);
    }
  }
  // Drop entry records for positions that are gone (sold, flattened, or
  // auto-closed at completion) so a later re-entry starts clean.
  for (const mint of [...entries.keys()]) {
    if (!state.positions.has(mint)) entries.delete(mint);
  }
  const sells = decideSells(state);
  // Never pyramid into a position we are selling in this same batch.
  const selling = new Set(sells.map((o) => o.mint));
  const buys = decideBuys(state, batch, crossed).filter(
    (o) => !(o.side === 'buy' && selling.has(o.mint) && state.positions.has(o.mint)),
  );
  const orders = [...sells, ...buys];
  // Defensive: the harness caps replies at 16 orders; we never expect
  // more than 10 (5 sells + 5 adds/entries), but never risk an OrderError.
  return orders.length > 15 ? orders.slice(0, 15) : orders;
}

await runBot({ onBatch });
