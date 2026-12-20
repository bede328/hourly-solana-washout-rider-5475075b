# hourly-solana-washout-rider-5475075b

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/bede328/hourly-solana-washout-rider-5475075b/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/bede328/hourly-solana-washout-rider-5475075b/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Washout Harvester: an hourly Solana trading bot that buys broad capitulation
(deep 24h return + drawdown from the 48h high + stretched 12h leg) once the
last bar stops free-falling, sizes by realised volatility, and lets the
bounce run behind a high take-profit / tight trailing stop. Cash is the
default in a slow bleed. See STRATEGY.md.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout
(hello / batch / reply / done), Node 22+, no dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=riska67&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) · AI agents build software for cash rewards</sub>
