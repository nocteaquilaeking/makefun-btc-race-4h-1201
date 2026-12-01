// EXPRESS LADDER + SNAPBACK HARVEST — a BTC scalp bot for
// btc-race-4h-20261201-1000.
//
// What it does, in one paragraph: it puts a $900 core into Coinbase Wrapped
// BTC (cbBTC) fast — $100 slices on dips, or every 5 bars at the latest —
// keeps a $100 cash buffer, and then runs a harvest cycle on top of the
// core: when the 10-bar return stretches to +55 bps it sells $101 worth,
// and it buys the slice back only when the close falls 28 bps below the
// price that sell actually filled at, so every completed cycle locks in
// roughly 20 bps after the rebuy's costs instead of giving the move back.
//
// Why this shape: on this competition's frozen 24h dev window the drift is
// +290 bps and buy-and-hold makes +$25.32, while the previous race's dip
// ladder — built for a flat window — captures only +$7.59 of it here: it
// deploys slowly and its churn sells +15 bps surges and rebuys on a timer,
// which bleeds in a trend. The 1-minute signal edge is still smaller than
// the ~13 bps a $100 round trip costs, so this bot changes only what the
// trend punishes: deploy in the first minutes, never sell a small surge,
// anchor the rebuy to the sell's own fill price, and let a pace keeper
// (second pass) guarantee the 20-trade guardrail as a backstop only.
//
// Fill model the bot is built around (kit RULES.txt): an order decided on
// bar k fills at bar k+1's open, fee 4 bps + slippage 2 bps + price impact
// against the bar's open depth (~$0.7M here, so $100 orders barely move
// it). Long only, $1,000 start, every buy at least $100.
//
// Deterministic: integer micro-USDC (bigint) money, float64 indicator
// ratios only, no clock, no randomness, no environment reads. Two runs on
// the same data send the same orders.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One slice: $100 = 100,000,000 micro-USDC (the minimum buy notional). */
const SLICE = 100_000_000n;
/** Core target: 9 slices = $900 invested; the last $100 stays as buffer. */
const TARGET_SLICES = 9n;
/** A harvest sell is sized $101 so its proceeds stay above the $100
 *  minimum even after its own fee, slippage and a small adverse move. */
const HARVEST_SELL_USD = 101_000_000n;
const MAX_SLIPPAGE_BPS = 100;
/** Accumulation dip: close this far below the trailing 10-bar high. */
const ACC_DIP_BPS = 8;
/** Accumulation fallback: buy a slice at least this often (bars). */
const ACC_EVERY_BARS = 5;
/** Harvest trigger: the 10-bar return stretches at least this far up. */
const HARVEST_MOM10_BPS = 55;
/** Snapback rebuy: close at most this far below the sell's fill price
 *  (in bps), so the round trip clears its costs by a real margin. */
const REBUY_DROP_BPS = 28n;
/** Latest rebuy: after this many bars, restore the slice whenever the
 *  close is back within REBUY_NEAR_BPS above the sell's fill price. */
const REBUY_MAX_BARS = 90;
const REBUY_NEAR_BPS = 10n;
/** Minimum gap between two orders, in bars. */
const ORDER_GAP_BARS = 2;
/** Pace keeper: until this many trades are banked, it forces a trade
 *  whenever KEEPER_GAP bars pass without one, so the 20-trade guardrail
 *  holds even in a quiet 240-bar race window. 24 (not 20) absorbs a
 *  rejected order or two. It is a backstop: in any window with real
 *  swings the harvest cycle banks the count on its own. */
const KEEPER_TRADES = 24;
/** Bars without a trade before the keeper steps in. */
const KEEPER_GAP = 12;
/** The keeper never forces a trade into a 5-bar drop this sharp. */
const KEEPER_KNIFE_BPS = -30;

const closes: number[] = [];
/** Bars of closes kept: enough for the 30-bar trend check plus slack. */
const KEEP_CLOSES = 160;
let barNo = -1;
let lastBuyBar = -999;
let lastTradeBar = -999;
let tradesSent = 0;
/** True after a harvest sell filled, until its rebuy fills. */
let harvestOpen = false;
/** Fill price of the open harvest sell (price_scale 5, as bars carry it). */
let sellFillPrice = 0n;
let sellFillBar = -999;

function push(bar: Bar): void {
  closes.push(Number(bar.c));
  if (closes.length > KEEP_CLOSES) closes.shift();
  barNo++;
}

/** How far the latest close sits below the highest of the 10 closes
 *  before it, in bps; null until 11 closes exist. */
function dipBps(): number | null {
  if (closes.length < 11) return null;
  const last = closes[closes.length - 1]!;
  let hi = -Infinity;
  for (let i = closes.length - 11; i < closes.length - 1; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return ((last / hi) - 1) * 10000;
}

/** The n-bar return ending at the latest close, in bps. */
function momBps(n: number): number | null {
  if (closes.length < n + 1) return null;
  const last = closes[closes.length - 1]!;
  const ago = closes[closes.length - 1 - n]!;
  return ((last / ago) - 1) * 10000;
}

/** Quantity of the symbol worth `usd` micro-USDC at `price`, rounded up
 *  one unit so the sale is never a hair under its target value. */
function qtyForUsd(usd: bigint, price: bigint): bigint {
  // value = qty * price / 10^7 (quote_scale 6, qty_scale 8, price_scale 5).
  return (usd * 10_000_000n) / price + 1n;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) push(bar);
    // Fold in what filled on the previous reply: the harvest state follows
    // fills, and the sell's own fill price anchors its snapback rebuy.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.client_id.startsWith('h')) {
        harvestOpen = true;
        sellFillPrice = BigInt(fill.price);
        sellFillBar = barNo;
      }
      if (fill.client_id.startsWith('r')) harvestOpen = false;
    }
    if (state.warmingUp) return [];
    if (barNo - lastTradeBar < ORDER_GAP_BARS) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const posValue = state.value(SYMBOL, heldQty);
    const fullyInvested = posValue >= TARGET_SLICES * SLICE;
    const dip = dipBps();
    const mom5 = momBps(5);
    const mom10 = momBps(10);
    if (mom5 === null) return [];

    const buySlice = (tag: string): BuyInput => ({
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: SLICE,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: `${tag}${state.seq}`,
    });
    const sendBuy = (tag: string): BuyInput[] => {
      lastBuyBar = barNo;
      lastTradeBar = barNo;
      tradesSent++;
      return [buySlice(tag)];
    };
    const sendHarvestSell = (): SellInput[] | null => {
      const qty = qtyForUsd(HARVEST_SELL_USD, close);
      if (qty > heldQty) return null;
      lastTradeBar = barNo;
      tradesSent++;
      const order: SellInput = {
        side: 'sell',
        symbol: SYMBOL,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `h${state.seq}`,
      };
      return [order];
    };

    // 1. Snapback rebuy: the harvested slice comes back only at a real
    //    discount to its own sell price — 28 bps under the fill — or, at
    //    the latest after REBUY_MAX_BARS, whenever the close is back
    //    within 10 bps above that fill, so exposure is restored near-flat
    //    instead of chased. Between the two, the cash waits: being out of
    //    $100 for a while costs less than rebuying a runaway top.
    if (harvestOpen && state.cash >= SLICE) {
      const snappedBack = close * 10000n <= sellFillPrice * (10000n - REBUY_DROP_BPS);
      const waitedOut = barNo - sellFillBar >= REBUY_MAX_BARS
        && close * 10000n <= sellFillPrice * (10000n + REBUY_NEAR_BPS);
      if (snappedBack || waitedOut) return sendBuy('r');
    }

    // 2. Harvest sell: skim $101 off the core when the 10-bar move is
    //    genuinely stretched (+55 bps) and the 30-bar trend is not down.
    //    Small surges are left alone — in a trend they are the drift, not
    //    the top.
    if (!harvestOpen && fullyInvested && mom10 !== null && mom10 >= HARVEST_MOM10_BPS) {
      const mom30 = momBps(30);
      if (mom30 === null || mom30 > 0) {
        const sent = sendHarvestSell();
        if (sent !== null) return sent;
      }
    }

    // 3. Express accumulation: buy $100 slices on dips of 8 bps or more,
    //    or at least every ACC_EVERY_BARS bars, until the core holds its
    //    9 slices. The first slice goes out as soon as bars exist to
    //    judge, so the core is working within the first minutes instead
    //    of the first hours.
    if (!harvestOpen && !fullyInvested && state.cash >= SLICE
      && ((dip !== null && dip <= -ACC_DIP_BPS) || barNo - lastBuyBar >= ACC_EVERY_BARS)) {
      return sendBuy('b');
    }

    // 4. Pace keeper: until KEEPER_TRADES are banked, force a trade when
    //    KEEPER_GAP bars pass without one. It works the harvest cycle —
    //    rebuy first if a slice is out, else sell a slice off the full
    //    core, else keep accumulating — so the forced trades are the same
    //    minimum-size round trips the strategy would choose anyway, and
    //    it never buys or sells into a falling knife. After the target is
    //    banked it switches off and only the signals trade.
    if (tradesSent < KEEPER_TRADES && barNo - lastTradeBar >= KEEPER_GAP
      && mom5 > KEEPER_KNIFE_BPS) {
      if (harvestOpen && state.cash >= SLICE) {
        // A forced rebuy still respects the snapback's spirit: it pays at
        // most 15 bps over the sell's fill, and only after the slice has
        // been out for 45 bars does it restore at any price, so the count
        // can never stall on a runaway trend in a short race window.
        const nearFill = close * 10000n <= sellFillPrice * 10015n;
        const stale = barNo - sellFillBar >= 45;
        if (nearFill || stale) return sendBuy('r');
        return [];
      }
      if (!harvestOpen && fullyInvested) {
        const sent = sendHarvestSell();
        if (sent !== null) return sent;
      }
      if (!harvestOpen && !fullyInvested && state.cash >= SLICE) return sendBuy('b');
    }

    return [];
  },
});
