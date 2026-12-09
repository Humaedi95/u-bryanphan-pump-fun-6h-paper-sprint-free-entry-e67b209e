# Pump.fun 6H Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Humaedi95/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Humaedi95/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the **Pump.fun 6H Paper Sprint** make.fun bounty (free entry, top 10 paid). It trades 10 SOL of paper money on a live 6-hour pump.fun replay, ranked by net PnL.

## Strategy

A momentum / mean-reversion hybrid built from first principles — and then
measured against the kit's dev data, which showed that a new coin's price
jumps in its first 1–2 slots, so with the harness's 2-slot fill latency any
momentum entry buys the top of that first jump and drifts down afterwards.
The bot therefore scalps the smallest, fastest edge available:

- **Buy on first real liquidity:** a coin is bought the moment its real SOL
  reserves first cross 2 SOL — only coins with genuine buying interest get
  there — and only within 500 slots of that crossing.
- **Small, fixed size:** 0.10 SOL per buy (capped by the 1%-of-real-reserve
  order cap and by free cash), max 5 open positions, so the bot rotates
  across many coins and clears the 20-mint round-trip bar without one bad
  coin hurting the book.
- **One trade per mint:** a coin that was sold is never bought again.
- **Tight exits:** take profit at +10%, stop loss at −5%, and a time exit
  after ~1000 slots (~7 minutes), so positions recycle fast and no single
  dead coin can cost much.

The bot is fully deterministic: every decision derives from the event stream only — no clock, no environment, no randomness — so two executions produce byte-identical action logs.

## How to run

Requires Node 22.18+ (the grader runs Node 22.23.4). No dependencies to install, no build step:

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the vendored shim in `vendor/makefun-bot.ts`.

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bot.ts` — the make.fun bot shim (protocol wire code).
- `.makefun/owner.json` — entry ownership claim file.

## License

MIT — see [LICENSE](LICENSE). Copyright © 2026 A HUMAEDI.
