# makefun-btc-race-4h-1201

[![make.fun competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![make.fun rank](https://make.fun/badge/btc-race-4h-20261201-1000/nocteaquilaeking/makefun-btc-race-4h-1201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![make.fun reward](https://make.fun/badge/btc-race-4h-20261201-1000/nocteaquilaeking/makefun-btc-race-4h-1201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

**Express Ladder + Snapback Harvest** is a trading bot for the make.fun BTC scalp race: it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with $1,000 of paper money.

## Strategy

1. **Express ladder (core, 90%).** Buys $100 slices on dips (close ≥8 bps below the trailing 10-bar high) or at least every 5 bars, until it holds about $900 — the core is working within the first minutes. A $100 cash buffer is always kept.
2. **Snapback harvest.** When the 10-bar return stretches to +55 bps with the 30-bar trend not down, it sells $101 worth off the core, then buys the slice back only when the close falls 28 bps below the price that sell actually filled at (read from the fill itself), so a completed cycle locks in roughly 20 bps after the rebuy's costs. If no snapback comes within 90 bars, it restores the slice whenever the close is back within 10 bps above the fill — near-flat, never chased.
3. **Pace keeper.** Until 24 trades are banked, it forces a harvest-cycle trade whenever 12 bars pass without one (a forced rebuy still respects a +15 bps cap over the sell fill unless the slice has been out 45 bars), so the 20-trade guardrail holds even in a quiet 240-bar race window. It never trades into a sharp 5-bar drop, and it switches off after 24 trades.

Everything is deterministic: integer micro-USDC arithmetic, float64 indicator ratios only, no clock, no randomness, no network, no files outside the repository.

## Why this shape

This race's frozen 24h dev window drifts +290 bps: buy-and-hold makes +$25.32 (but fails the 20-trade guardrail with 1 trade), the active-trading baselines lose heavily (ema-cross −$74.32, adx-momentum −$53.91, rsi-bollinger −$13.57), and our previous race's dip ladder — built for a flat window — captures only +$7.59 of the drift here (108 trades, max drawdown 3.52%): it deploys slowly and its churn sells +15 bps surges and rebuys on a timer, which bleeds in a trend. This entry keeps the proven long-core shape and fixes exactly what the trend punishes: deploy in minutes, never sell a small surge, anchor the rebuy to the sell's own fill price.

Local grade on the dev window (`grade-local --driver process`, run twice on the committed tree with identical action logs): **net PnL +$16.54, 31 trades, max drawdown 3.22%** — passes the dev gate and the guardrails, with a lower drawdown than both buy-and-hold (3.31%) and the previous entry (3.52%) on this same window.

## Run it

The entrypoint is `main.ts` (Node 22, standard library only). The kit's SDK shim is vendored byte-identical at `vendor/makefun-bars.ts`. Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```
