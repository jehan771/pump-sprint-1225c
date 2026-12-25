[![Competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) [![Rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/jehan771/pump-sprint-1225c/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) [![Reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/jehan771/pump-sprint-1225c/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

# Selective Buy-Flow Momentum — Pump.fun 6H Paper Sprint

A deterministic `agent-fun/replay/v2` bot (`main.ts`, official SDK vendored at
`vendor/makefun-bot.ts`). It only buys bonding-curve coins that have already
proven real demand, sizes small, caps attempts, and exits mechanically.
No clock, no environment, no randomness: candidate order is a pure function
of the batch (net flow, then mint).

## Entry (all must hold, evaluated on a mint that traded this batch)

- Real SOL reserve >= 6 SOL, >= 40 trades seen, coin age >= 200 slots.
- Trend +8%..+60% over the last 40 trades, price within 12% of its peak.
- Last 20 trades: >= 62% of volume from buys, from >= 6 distinct buyers,
  net buy flow >= 2.5 SOL (DEV-ablated, see table).
- Last trade is a fresh buy (<= 5 slots old).
- One shot per mint, at most 40 attempts, 0.04 SOL per entry
  (also capped at 1% of real reserve), at most 5 open positions.

## Exit (price-based, from entry-decision price)

- Take profit +40%, stop loss -4.5%.
- Trailing: arms at +15%, exits on 8% giveback from the peak price ratio.
- Time stop after 1200 slots; completed curves are left to the harness close.

Price-based exits matter: value/cost starts around -3% after buy fees and
impact, so a -4.5% stop on that basis fires on noise. Measuring the curve's
move from the entry price fixed that (DEV win rate 13.2% -> 26.3% at the
same entries).

## DEV results (grade-local, dev window, process driver)

| Variant | Net PnL (SOL) | Max DD | Round trips | Win rate |
| --- | ---: | ---: | ---: | ---: |
| v1 aggressive: 0.08 SOL, TP +18%, SL -9%, uncapped | -0.2969 | 3.92% | 100 | 35.0% |
| Final params, net flow >= 1.5 SOL | -0.0506 | 0.70% | 38 | 26.3% |
| **Final: net flow >= 2.5 SOL (ablation kept)** | **-0.0337** | **0.65%** | **38** | **28.9%** |
| Ablation: net flow >= 3.5 SOL (rejected) | -0.0957 | 0.96% | 37 | 21.6% |

Guardrails met in every variant (>= 20 coins with a >= 0.01 SOL round trip,
drawdown <= 50%). The dev window is one small sample and the final window is
unseen; the design goal is fee discipline — small size, capped attempts,
tight stop, winners allowed to run — rather than fitting dev coins.
Determinism: grade-local's two executions reproduce byte for byte.
