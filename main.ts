// Mostly-long BTC scalper for the 4-hour bars race (agent-fun/bars-replay/v1).
//
// What the dev window (24h of cbBTC 1-minute bars, $59,207 -> $60,926, +290 bps)
// taught us:
// - Dips do NOT bounce here: after a 5-bar drop of 25 bps the next 5 bars
//   average -1 bp (the previous race's window gave +12 bps). The old dip-buy
//   bot loses money on this window (-$0.69 on 205 trades).
// - The money is the drift: buy-and-hold makes +$25.32. The house trend bots
//   all lose (ema-cross -$74.32, adx-momentum -$53.91) by whipsawing in chop.
// - So: stay long almost all the time, in $100 slices up to $1,000, and pay
//   for the 20-trade guardrail with small churn round trips instead of with
//   trend exits. A churn round trip costs ~15 bps, so it is throttled and
//   kept as cheap as possible.
//
// How it works:
// - Entry: buy one $100 slice per bar until 10 slices ($1,000) are held,
//   from the first bar. No trend filter on entry: the drift is the edge.
// - Crash exit: if the 60-bar return stays at or below -150 bps, or the
//   price stays 120 bps or more below its peak, for 20 straight bars, sell
//   out one slice per bar. Re-enter when the 60-bar return turns >= 0.
// - Churn: while effectively full, sell one slice (worth $102 at the close,
//   so the ~$101.90 proceeds always afford the $100 rebuy) when the 3-bar
//   return reaches +20 bps, at most one churn sell per 25 bars and at most
//   3 slices out at once; the slice is bought back on the next bar. The
//   $102 sell / $100 buy leaves ~$2 of cash per round trip; when cash has
//   rebuilt to $100 and the position is light (< $980), a top-up buy puts
//   it back to full size.
// - Guardrail floor: if no fill has landed for 30 bars, force a churn sell
//   anyway. That guarantees about one round trip per 31 bars, i.e. 24
//   trades in a 240-bar race window, even in a dead market (a perfectly
//   flat 4h window still yields 24 trades).
// - Cash-trap fix: after an exit and re-entry the bot holds 9 slices and
//   under $100 cash, which used to freeze it (a $100 buy needs $100 cash).
//   A churn sell from 9 slices regenerates the cash, so churn is allowed
//   from 9 slices up, and a build that cannot buy falls through to churn
//   instead of returning empty.
// - No new entries in the last 15 minutes of a window (dev ends
//   2026-12-02T10:01Z, race ends 2026-12-02T14:15Z, told apart by bar time).
//
// Measured on the dev window (offline replica of the harness fill model,
// then confirmed by grade-local): net PnL about +$14.92 on 132 trades,
// max drawdown about 3.0%. Every 240-bar block of the dev window yields
// 24-43 trades fresh, and a mirrored (falling) window loses about -$27
// with max drawdown under 5%.
// Deterministic: every decision comes from the bars and the account only.
// No clock, no environment, no randomness. One order per reply at most.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// One slice is $100 = 100_000_000 micro-USDC, the minimum notional.
const BUY_SLICE = 100_000_000n;
// A churn/exit sell is sized to $102 at the latest close, so its proceeds
// (about $101.90 after fee, slippage and impact) always afford the $100 rebuy.
const SELL_VALUE = 102_000_000n;
const MAX_SLIPPAGE_BPS = 150;
// Full size is 10 slices; 9 counts as effectively full for churn (see the
// cash-trap fix above); top-ups may take it to 11 while the bleed is repaid.
const FULL_SLICES = 10;
const TOP_UP_SLICES = 12;
const TOP_UP_VALUE = 980_000_000n;
// Trend exit: 60-bar return <= -150 bps, or 120 bps below the peak, for
// 20 straight bars; re-enter when the 60-bar return is >= 0.
const ENTER60_BPS = 0n;
const EXIT60_BPS = -150n;
const PEAK_DROP_BPS = 120n;
const PERSIST_BARS = 20;
// Churn: 3-bar rise >= +20 bps, at most one sell per 25 bars, at most 3 out.
const CHURN_UP_BPS = 20n;
const CHURN_GAP_BARS = 25;
const CHURN_MAX = 3;
// Forced churn when no fill has landed for this many bars.
const FORCE_IDLE_BARS = 30;
// No fresh entries in the last 15 minutes of a window.
const NO_ENTRY_MINUTES = 15;
// Window ends, in bar-time ms: dev ends 2026-12-02T10:01:00Z, race ends
// 2026-12-02T14:15:00Z; race bars start at/after 2026-12-02T10:00:00Z.
const DEV_END_MS = 1796119260000;
const RACE_END_MS = 1796134500000;
const RACE_START_MS = 1796119200000;

// --- run state (all derived from bars + fills, so replays are identical) ---
const closes: bigint[] = [];
let peakClose = 0n;
let slices = 0;
let target = 100;
let downCount = 0;
let coolSeq = -100;
let churned = 0;
let lastFillSeq = -100;

function retBps(now: bigint, then: bigint): bigint {
  return ((now - then) * 10000n) / then;
}

/** Quantity worth SELL_VALUE at `close`, rounded up, capped at what is held. */
function sellQty(held: bigint, close: bigint): bigint {
  const q = (SELL_VALUE * 10_000_000n + close - 1n) / close;
  return q > held ? held : q;
}

/** A buy of one $100 slice. Any buy re-buys one churned slice, if any is out. */
function buySlice(): OrderInput[] {
  if (churned > 0) churned -= 1;
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: BUY_SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

function sellSlice(held: bigint, close: bigint): OrderInput[] {
  const q = sellQty(held, close);
  if (q <= 0n) return [];
  return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') slices += 1;
    else slices -= 1;
    lastFillSeq = state.seq;
  }
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined || state.warmingUp) return [];
  const close = BigInt(bar.c);
  closes.push(close);
  const n = closes.length;
  const seq = state.seq;
  const endMs = bar.t >= RACE_START_MS ? RACE_END_MS : DEV_END_MS;
  const minsLeft = Math.floor((endMs - bar.t) / 60000);
  const r3 = n >= 4 ? retBps(close, closes[n - 4]!) : 0n;
  const r60 = n >= 61 ? retBps(close, closes[n - 61]!) : 0n;

  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held > 0n && close > peakClose) peakClose = close;
  if (held === 0n) peakClose = 0n;
  const peakDrop = peakClose > 0n ? ((peakClose - close) * 10000n) / peakClose : 0n;

  if (n >= 61) {
    if (r60 <= EXIT60_BPS || peakDrop >= PEAK_DROP_BPS) downCount += 1;
    else downCount = 0;
    if (downCount >= PERSIST_BARS) target = 0;
    else if (r60 >= ENTER60_BPS) target = 100;
  }
  if (minsLeft < NO_ENTRY_MINUTES && held === 0n) target = 0;

  if (target === 0) {
    if (slices > 0) return sellSlice(held, close);
    return [];
  }

  // Build toward 10 slices. If cash is short (an exit/re-entry left under
  // $100), fall through so a churn sell below can regenerate it.
  if (slices < FULL_SLICES) {
    if (state.cash >= BUY_SLICE && minsLeft >= NO_ENTRY_MINUTES) return buySlice();
    if (slices === 0) return [];
  }

  // Top-up: churn bleed shrinks the position ~$2 per round trip; when cash
  // has rebuilt to $100 and the position is light, buy it back. (A buy here
  // also re-buys a churned slice, via buySlice, if one is out.)
  const posValue = state.value(SYMBOL, held);
  if (
    slices < TOP_UP_SLICES &&
    state.cash >= BUY_SLICE &&
    posValue < TOP_UP_VALUE &&
    minsLeft >= NO_ENTRY_MINUTES
  ) {
    return buySlice();
  }

  // Effectively full: churn sell into strength (throttled by CHURN_GAP_BARS),
  // or a forced churn when idle too long (spaced by lastFill + rebuy latency,
  // about 31 bars, so it guarantees the 20-trade floor even in a dead market).
  const idle = seq - lastFillSeq >= FORCE_IDLE_BARS;
  const r3Signal = r3 >= CHURN_UP_BPS && seq - coolSeq >= CHURN_GAP_BARS;
  if (slices >= FULL_SLICES - 1 && minsLeft >= NO_ENTRY_MINUTES && (r3Signal || idle) && churned < CHURN_MAX) {
    coolSeq = seq;
    churned += 1;
    return sellSlice(held, close);
  }
  return [];
}

await runBars({ onBatch });
