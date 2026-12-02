// Trend-Gated Breakout Rider — a tokenized-stock trading bot for
// make.fun's stocks-race-24h-20261202-0400 (agent-fun/bars-replay/v1).
// It trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC,
// one minute at a time, long only, from a 1,000 USDC paper start.
//
// Why it is built this way. A full-size round trip in this replay costs
// about 42 bps in fees, slippage and price impact, and one-minute prices
// are mostly noise: on the dev window every fast baseline in the kit
// (ema-cross, rsi-bollinger, adx-momentum, 24-bar momentum) lost money,
// and so did every unfiltered breakout variant tried while designing
// this bot. What survived testing is patience plus proof of trend:
//
//   Trend gate: an asset may only be entered while its recent path is
//   efficient — over the last 180 closes, the net move is at least a
//   quarter of the total path travelled (Kaufman's efficiency ratio
//   >= 0.25). In chop the ratio sits far below that and the bot holds
//   cash instead of paying 40-odd bps to ride noise both ways.
//
//   Entry: the close breaks above the highest close of the previous
//   120 bars, sized at 25% of equity. A confirmation tranche of 15%
//   follows 30 bars later if the position is in profit, and up to two
//   10% adds follow fresh 120-bar highs at least 60 bars apart, again
//   only while in profit — size is added to strength, never to weakness,
//   and never past the 50%-of-equity position cap.
//
//   Exit: half the position is sold once at +150 bps over cost; the
//   rest leaves on a trailing stop 120 bps below the position's peak
//   value since entry, or a hard stop 80 bps below cost, whichever
//   fires first. At most 8 round trips per asset per window bound the
//   damage a day that fakes the gate out can do.
//
// Nothing here is fitted to the dev window: every parameter is a round
// number chosen on a plateau — perturbing any of them by a quarter to a
// third in an offline replica of the harness fill model kept the dev
// result between +$4 and +$13 and the mirrored (down-trending) dev
// window between -$5 and -$10, against -$20 for buy-and-hold mirrored.
// The bot never reads the clock, the environment or any randomness, and
// all math is integer math on the raw prices, so runs are deterministic.
//
// Dev-window result (kit grade-local, --driver process): see README.md.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
// Efficiency-ratio window: the gate reads the last ER_BARS closes.
const ER_BARS = 180;
// Breakout lookback: the close must beat the highest of the previous
// LOOKBACK closes.
const LOOKBACK = 120;
const BPS = 10_000n;
// Entry size, confirmation tranche and adds, as bps of equity.
const ENTRY_BPS = 2_500n;
const TRANCHE_BPS = 1_500n;
const ADD_BPS = 1_000n;
// The confirmation tranche waits this many bars after entry.
const TRANCHE_DELAY = 30;
// Adds must be at least this many bars apart, at most this many.
const ADD_GAP = 60;
const MAX_ADDS = 2;
// Take profit: sell half once the position is this many bps over cost.
const TAKE_PROFIT_BPS = 150n;
// Trailing stop: exit at this many bps below the peak position value.
const TRAIL_BPS = 120n;
// Hard stop: exit at this many bps below cost.
const STOP_BPS = 80n;
// Round trips allowed per asset in one window.
const MAX_ROUND_TRIPS = 8;
// Slippage cap on every order, in bps from the latest close.
const MAX_SLIPPAGE_BPS = 150;

interface Episode {
  // Batch seq at which the entry was decided.
  entrySeq: number;
  // Peak position value (quote units) since entry.
  peakValue: bigint;
  // Whether the confirmation tranche has been sent.
  trancheDone: boolean;
  // Whether the take-profit half has been sold.
  tookProfit: boolean;
  // Adds sent this episode, and the seq of the last one.
  adds: number;
  lastAddSeq: number;
  // A full exit has been decided and not yet seen filled.
  exitPending: boolean;
}

// Closes seen so far per symbol, newest last, as raw bigints.
const closes = new Map<string, bigint[]>();
// Live episode per symbol, present only while a position is open (or an
// entry is in flight).
const episodes = new Map<string, Episode>();
// Completed round trips per symbol.
const roundTrips = new Map<string, number>();

function history(symbol: string): bigint[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

// Efficiency ratio of the last ER_BARS closes, as an exact comparison:
// true when |net move| * 4 >= total path (ratio >= 0.25).
function trendIsEfficient(h: bigint[]): boolean {
  if (h.length < ER_BARS + 1) return false;
  const w = h.slice(h.length - ER_BARS - 1);
  let net = w[w.length - 1] - w[0];
  if (net < 0n) net = -net;
  let path = 0n;
  for (let i = 1; i < w.length; i++) {
    const d = w[i] - w[i - 1];
    path += d < 0n ? -d : d;
  }
  return path > 0n && net * 4n >= path;
}

// Highest close among the LOOKBACK closes before the newest one.
function channelHigh(h: bigint[]): bigint {
  let hi = 0n;
  for (let i = h.length - LOOKBACK - 1; i < h.length - 1; i++) {
    if (h[i] > hi) hi = h[i];
  }
  return hi;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const orders: OrderInput[] = [];

  for (const symbol of SYMBOLS) {
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) continue;
    const h = history(symbol);
    h.push(BigInt(bar.c));

    const position = state.positions.get(symbol);
    const qty = position?.qty ?? 0n;
    let ep = episodes.get(symbol);

    if (qty === 0n) {
      // Flat. A filled exit closes the episode and counts the trip.
      if (ep !== undefined) {
        if (ep.exitPending) {
          roundTrips.set(symbol, (roundTrips.get(symbol) ?? 0) + 1);
        }
        episodes.delete(symbol);
        ep = undefined;
      }
      // Entry: enough history, the trend gate open, a fresh breakout,
      // and round trips left for this asset.
      if (h.length < Math.max(LOOKBACK, ER_BARS) + 1) continue;
      if ((roundTrips.get(symbol) ?? 0) >= MAX_ROUND_TRIPS) continue;
      if (!trendIsEfficient(h)) continue;
      if (h[h.length - 1] <= channelHigh(h)) continue;
      const want = (state.equity * ENTRY_BPS) / BPS;
      const room = state.weightRoom(symbol);
      let spend = want < room ? want : room;
      if (spend > state.cash) spend = state.cash;
      if (spend < 1_000_000n) continue; // below the 1 USDC minimum
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      episodes.set(symbol, {
        entrySeq: state.seq,
        peakValue: 0n,
        trancheDone: false,
        tookProfit: false,
        adds: 0,
        lastAddSeq: state.seq,
        exitPending: false,
      });
      continue;
    }

    // Holding. An episode should exist; if the position appeared without
    // one (it cannot in this bot's own flow), start a defensive episode
    // anchored at the position's cost so the stops still guard it.
    if (ep === undefined) {
      ep = {
        entrySeq: state.seq,
        peakValue: 0n,
        trancheDone: true,
        tookProfit: false,
        adds: MAX_ADDS,
        lastAddSeq: state.seq,
        exitPending: false,
      };
      episodes.set(symbol, ep);
    }
    const cost = position!.cost;
    const value = state.value(symbol, qty);
    if (value > ep.peakValue) ep.peakValue = value;

    // Take profit once: sell half at +150 bps over cost. The qty guard
    // keeps a dust position (a single raw unit) from producing a
    // zero-quantity sell, which the protocol rejects.
    if (
      !ep.tookProfit &&
      qty >= 2n &&
      value * BPS >= cost * (BPS + TAKE_PROFIT_BPS)
    ) {
      ep.tookProfit = true;
      orders.push({
        side: 'sell',
        symbol,
        qty: qty / 2n,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      continue;
    }

    // Stops: trailing 120 bps under the peak value, or 80 bps under cost.
    if (
      value * BPS <= ep.peakValue * (BPS - TRAIL_BPS) ||
      value * BPS <= cost * (BPS - STOP_BPS)
    ) {
      ep.exitPending = true;
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      continue;
    }

    // Confirmation tranche: 30 bars after entry, only in profit.
    if (
      !ep.trancheDone &&
      state.seq - ep.entrySeq >= TRANCHE_DELAY &&
      value > cost
    ) {
      ep.trancheDone = true;
      const room = state.weightRoom(symbol);
      const want = (state.equity * TRANCHE_BPS) / BPS;
      const spend = want < room ? want : room;
      if (spend >= 1_000_000n && spend <= state.cash) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: spend,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        ep.lastAddSeq = state.seq;
      }
      continue;
    }

    // Adds: a fresh channel high, in profit, spaced out, at most twice.
    if (
      ep.adds < MAX_ADDS &&
      state.seq - ep.lastAddSeq >= ADD_GAP &&
      value > cost &&
      h.length >= LOOKBACK + 1 &&
      h[h.length - 1] > channelHigh(h)
    ) {
      const room = state.weightRoom(symbol);
      const want = (state.equity * ADD_BPS) / BPS;
      const spend = want < room ? want : room;
      if (spend >= 1_000_000n && spend <= state.cash) {
        ep.adds += 1;
        ep.lastAddSeq = state.seq;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: spend,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
