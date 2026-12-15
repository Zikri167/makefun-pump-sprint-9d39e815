# makefun-pump-sprint-9d39e815

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Zikri167/makefun-pump-sprint-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Zikri167/makefun-pump-sprint-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) on make.fun (pumpfun-replay/v2, 10 SOL paper capital, ranked by net PnL).

## Strategy: viral breadth

Most memecoin pumps are one wallet painting volume; those die instantly. A pump carried by dozens of distinct buyers with real net SOL inflow tends to keep going for a few minutes. The bot tracks every coin's trailing 60-slot and 30-slot windows (distinct buyers, net flow, largest-buyer share, buy count, price momentum, age, price vs peak, real reserve) and only buys when demand is genuinely broad: at least 55 distinct buyers and 11 SOL net inflow in 60 slots, no single buyer above 13% of buy volume, healthy 30-slot momentum, a 12–70 SOL real reserve, and price still near its peak.

Entries start at 0.35 SOL (clamped to the 100 bps-of-reserve order cap) and pyramid in tranches only while the breadth signal persists and the position is in profit, up to 2.6 SOL per position and 4.2 SOL total exposure across at most 4 main positions. Exits: a hard stop at 87% of cost, a trailing stop armed at +10% that sells 15% below the peak, half banked at +55%, a 300-slot time stop, and an early exit when breadth collapses. New entries pause below a 7.25 SOL equity floor. Small 0.015 SOL probe round-trips, paced across the window on many different active coins, satisfy the 20-coin round-trip guardrail without disturbing main exposure.

The bot is fully deterministic and offline: no clock, no randomness, no network, standard library only.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/replay/v2 protocol on stdin/stdout (hello, then one batch per slot, replying with orders). With the competition kit, grade it locally via `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
