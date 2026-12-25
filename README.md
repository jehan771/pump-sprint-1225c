[![Competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) [![Rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/jehan771/pump-sprint-1225c/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) [![Reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/jehan771/pump-sprint-1225c/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

# Fee-Budget Sniper: selective entries, capped attempts, fast asymmetric exits

A deterministic pump.fun replay bot (`agent-fun/replay/v2`, entrypoint
`main.ts`, official kit SDK vendored at `vendor/makefun-bot.ts`). The premise
is capital preservation on a board where most entries finish negative:
round-trip fees (~1.25% per side plus transaction fees) punish frequent
trading, so this bot trades rarely, small, and only on curves that already
look liquid and broadly bought.

## Strategy

- **Entry** (one shot per mint, at most 40 attempts in the whole window):
  real SOL reserve at least 6, at least 40 prior trades, at least 200 slots
  old, price up 8–60% over the last 40 trades (trending, not parabolic),
  within 12% of the recent peak, at least 62% of the last 20 trades' volume
  from at least 6 distinct buyers, at least 1.5 SOL of recent flow, and the
  latest trade a buy within the last 30 slots. Candidates are ranked by flow
  quality (buy share, buyer breadth, capped trend), not raw momentum.
- **Size**: 0.04 SOL per order, further capped at 80% of the harness
  1%-of-real-reserve limit; orders under 0.02 SOL are skipped. At most the
  harness's 5 open positions; the rest stays in cash.
- **Exit**: take-profit +40%, stop-loss −4.5%, trailing exit after a +15%
  peak gain on an 8% giveback, hard time stop at 1200 slots, immediate exit
  if the curve completes. Buy slippage cap 600 bps, sell cap 2000 bps so
  exits fill.
- **Determinism**: no clock, randomness, network, or environment reads; all
  state comes from batch events and the reported account.

## Local DEV results (kit `grade-local`, process driver)

Measured on the kit's dev window; the final window is unseen and these
numbers are not a forecast.

| Variant | Net PnL (SOL) | Max drawdown | Round trips | Win rate |
| --- | ---: | ---: | ---: | ---: |
| v1: 0.08 SOL, TP +18% / SL −9%, uncapped | −0.329 | 4.43% | 114 | 35.1% |
| Final: 0.04 SOL, TP +40% / SL −4.5%, trailing, 40-attempt cap | −0.031 | 0.53% | 38 | 31.6% |

Alternatives tested on the same DEV window and rejected: tighter momentum
(−0.450 SOL, 55 round trips), dip-buying (−0.308 SOL at larger size, worse
per unit turnover), early momentum (−0.597 SOL, 120 round trips), stricter
flow filters (−0.052 SOL), and the final strategy without the attempt cap
(−0.172 SOL over 114 round trips — the cap is a fee budget: past ~40
attempts the extra trades paid fees without a measured edge). The final
configuration still loses on DEV; it loses roughly ten times less than v1
while clearing the 20-coin guardrail (38 distinct coins) with drawdown far
under the 50% limit, which is the honest claim for it.
