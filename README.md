# Stock Race Bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![make.fun rank](https://make.fun/badge/stocks-race-24h-20261202-0400/kikaymalla93-bot/stock-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun reward](https://make.fun/badge/stocks-race-24h-20261202-0400/kikaymalla93-bot/stock-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the make.fun bounty [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400). It trades four tokenized US stocks and ETFs on Solana (NVDAX, QQQX, SPYX, TSLAX) against USDC, minute by minute, on 1-minute on-chain bars, starting with $1,000 of paper money. Nothing is traded for real.

## Strategy

Long only, fully deterministic (no clock, no environment, no randomness):

1. **Slow trend rotation (core).** Every 120 bars, starting at bar 240, rank the assets whose EMA(60) of closes sits above their EMA(180) by trailing 240-bar return and hold the top 2, each at 30% of equity. Assets that fall out of the top 2 are sold; buys for incoming assets are sent on the next batch, because a sell's proceeds never fund a buy of the same reply.
2. **Mean reversion (satellite).** An asset not held that closes 0.7% or more below its 60-bar simple moving average is bought at 10% of equity, and sold when its close recovers to the average or moves 0.6% either way from the entry close.

A full round trip costs about 30 bps in fee plus slippage (plus a few bps of pool impact), so both legs only trade on moves far larger than that.

## Run

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) and runs on Node 22 with only the standard library:

```sh
node main.ts
```

## Dev-window result

Graded locally with the kit's `grade-local` (`--driver process`) on the frozen 24-hour dev window: **net PnL +$2.29, 28 trades, max drawdown 1.1%, Sharpe 0.006** — above $0, so it passes the dev gate, and above the 20-trade guardrail with drawdown far under 25%. The two graded executions reproduced byte for byte.

## License

MIT — see [LICENSE](LICENSE).
