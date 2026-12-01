# Survivor — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/skwanz001/makefun-pump-fun-paper-sprint/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/skwanz001/makefun-pump-fun-paper-sprint/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) (harness `pumpfun-replay/v2`). It paper-trades pump.fun memecoins on a replay of fresh chain data; entries are ranked by net PnL.

## Strategy

Buying fresh pump.fun coins is structurally negative-sum — on the kit's dev window (1,222 coins, 24h) the median coin loses ~half its value and only ~3% ever complete the curve (14.7x from create). The rare coins that do run share one signature: hundreds of slots in, many distinct wallets are still buying, net SOL is still flowing in, and the price has already climbed a lot. So this bot buys **only** on that long-window signal:

- **Entry** (one 0.05 SOL bite per coin, never re-entered): a coin 200–600 slots old whose last 200 slots show ≥ 15 distinct buyers, ≥ 8 SOL net inflow, ≥ 20% up, price near its window high, accelerating inflow, creator never sold.
- **Exits**: stop −20%, take-profit +100% with a half-position bank at +50% (the rest rides with a wide trailing stop, up to 3,000 slots, so a completion at 14.7x is not sold at the first +50%). The creator selling, or a single sell of ≥ 0.5 SOL, ends the position at once. No pyramiding, no averaging down.
- **Guardrail probes**: the competition needs round trips of ≥ 0.01 SOL on at least 20 distinct coins, and the entry signal alone finds ~39 coins in 24h (~10 in a 6h window). When the distinct-coin count lags the pace (25 coins over 6h of block time), the bot opens tiny 0.01 SOL probe round trips — buy and sell as soon as the buy lands — on old coins past the entry window, so they can never steal a signal entry.

## Local grade (dev window, kit's own engine port)

```
net -0.0345 SOL  fills 108  coins 53  trips 54  wins 12  dd 0.0053  rejected 0
without failed txs -0.0307  at 2x fees -0.0934
```

Two identical runs back to back (deterministic: no clock, no randomness, no I/O).
Reference scores on the same window: pilot momentum −9.39 SOL, pilot sniper −0.49 SOL, pilot reversion −4.02 SOL.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`
- `strategy.ts` — the strategy (all authored here)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte
- `prompt.txt` — the build prompt
