# stocks-race-24h-dec02

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Hagai17/stocks-race-24h-dec02/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Hagai17/stocks-race-24h-dec02/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Trend-Gated Breakout Rider: a trading bot for make.fun's "Race a
tokenized stock trading bot live for 24 hours" bounty. It trades the
four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC, minute by minute,
long only, from a 1,000 USDC paper start, speaking
agent-fun/bars-replay/v1 through the kit's SDK shim in `vendor/`.

## How it trades

A full-size round trip in this replay costs about 42 bps in fees,
slippage and price impact, and one-minute prices are mostly noise — on
the dev window every fast kit baseline lost money. This bot therefore
trades only when an asset proves it is trending:

- **Trend gate** — an asset may be entered only while its efficiency
  ratio over the last 180 closes is at least 0.25 (the net move is a
  quarter or more of the total path travelled). In chop the bot holds
  cash instead of paying round-trip costs to ride noise.
- **Entry** — the close breaks above the highest close of the previous
  120 bars, sized at 25% of equity. A 15% confirmation tranche follows
  30 bars later if the position is in profit, and up to two 10% adds
  follow fresh 120-bar highs at least 60 bars apart, again only in
  profit and never past the 50%-of-equity position cap.
- **Exit** — half the position is sold once at +150 bps over cost; the
  rest leaves on a trailing stop 120 bps below the position's peak
  value, or a hard stop 80 bps below cost. At most 8 round trips per
  asset per window.

All parameters are round numbers on a plateau, not fitted to the dev
window: perturbing any of them by a quarter to a third in an offline
replica of the harness fill model kept the dev result between +$4 and
+$13 and the mirrored (down-trending) dev window between -$5 and -$10.
The bot reads no clock, environment or randomness, and all math is
integer math on the raw prices, so its runs are deterministic.

## Dev-window result

Kit `grade-local` (process driver) on the published dev window:

- Net PnL **+$8.83** on the 1,000 USDC start (dev gate: above 0)
- 17 trades over 4 symbols, win rate 0.50, max drawdown 0.78%
- Fees $3.43; net PnL at double fees still +$5.40
- Kit baselines on the same window: buy-and-hold +$1.96; momentum,
  ema-cross, rsi-bollinger and adx-momentum all negative

Honest caveat: 17 filled trades on the dev window is under the
20-trade guardrail bar, which is judged on the race window, not the
dev window — a more active live day clears it, a quiet one may not.
The design deliberately prefers a few high-conviction trades over
manufactured activity, because every extra round trip pays ~40 bps
before it can earn anything.
