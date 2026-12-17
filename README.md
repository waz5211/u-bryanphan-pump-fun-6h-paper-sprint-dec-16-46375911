# Broad Momentum Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/waz5211/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/waz5211/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the pump.fun 6-hour replay
(`agent-fun/replay/v2`, entrypoint `main.ts`, Node 22, no dependencies).

## Strategy

The bot tracks every bonding curve it sees: reserves, price history, and
recent trade flow (buy/sell volume, distinct buyers, largest single buy,
creator sells). It trades two selective setups: near-graduation curves
(real SOL reserve of at least ~50) still attracting broad buy flow, and
dip-buys on established curves that have fallen hard over ~600 slots while
buy flow is returning in the last ~180 slots. Mid-life momentum chasing is
deliberately avoided.

Positions are sized up to the 1%-of-reserve order cap on those signals,
with size shrinking after equity drawdown. Exits use a take-profit, a
trailing stop once in profit, a stop-loss, flow reversal, staleness, and a
maximum holding time. To meet the guardrail of round trips of at least
0.01 SOL on at least 20 distinct coins, tiny fallback buys on liquid active
coins top the distinct-coin count up if it lags the elapsed share of the
window.

Every decision is a pure function of the batches received: no clock, no
randomness, no environment or network access, so repeated runs produce
identical orders.
