[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/luthfi130502/sprint-solana-6h-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/luthfi130502/sprint-solana-6h-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Sprint Solana Memecoin Paper-Trading Bot

A late-curve climber for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) bounty on [make.fun](https://make.fun). It trades 10 SOL of paper money on a replay of Solana memecoin (pump.fun) chain data.

## Strategy

Measured on the 6-hour dev window (1,222 coins, 128k events):

- **Enter** exactly when a coin's real SOL reserve first crosses **40 SOL**, and only when the climb was a real one: 25 → 40 SOL in ≤ 500 slots, in ≥ 10 trades, with no single buy above 10 SOL in the 20–40 SOL leg (fast, broad, whale-free). Coins that do the leg in 3–4 trades are single-slot bursts that crash 80%+ within a few slots — they are skipped.
- **Pyramid**: add 80% of the harness per-batch cap each time the real reserve grows another 2 SOL since the last buy filled, up to 3 SOL total per coin.
- **Exit**: sell everything at **78 SOL** real (just before completion at 85), on a **−30% stop-loss** from the first fill, or on a **stall exit** (no reserve growth for 300 trades while under +30%).
- Sizing stays at 80% of the harness 1%-of-real-reserve per-batch cap: a full-cap buy is rejected whenever the reserve grew in the batch being answered.

## Dev results (kit `grade-local`, `--driver process`)

- **Net PnL: +9.22 SOL** (+92.2% on 10 SOL capital), max drawdown **27.6%** (limit 50%)
- 26 round trips, 34.6% win rate, 26 distinct mints, 141 fills, 1 rejected order
- Deterministic: two independent grade-local runs produce byte-identical action logs (same `action_log_sha256`)

## Run

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

`main.ts` is the whole bot (TypeScript, zero dependencies, runs under `node` as-is); `vendor/makefun-bot.ts` is the kit's own bot shim, copied verbatim. No clock, no randomness, no environment reads — every decision is a pure function of the events seen, so the two grading executions agree byte for byte.

## License

MIT — see [LICENSE](LICENSE).
