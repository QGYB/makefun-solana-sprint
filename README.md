# Solana Sprint Paper-Trading Bot

[![make.fun competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![make.fun rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/QGYB/makefun-solana-sprint/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![make.fun reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/QGYB/makefun-solana-sprint/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

The bot waits for bonding curves to mature, then trades accelerating demand across multiple wallets near a recent high or renewed buying after a 30–45% dip. It skips curves after a creator sale, filters concentrated demand, and adds to positions in small increments as prices rise. Stop losses, trailing exits, partial rebound exits, and time limits manage positions. Small round trips on liquid curves keep progress toward the distinct-mint guardrail.

Run from this directory with Node 22.18 or later and connect stdin and stdout to the make.fun replay harness.

```sh
node main.ts
```

## Dev-window result

The kit’s process grader measured **+0.043871555 SOL** net PnL on the 24-hour dev replay, with 93 fills across 37 qualifying mints and 1.16% maximum drawdown. The bot passed both guardrails, and its two executions produced identical action logs.

Three coins made 98% of the gains. Without them, net PnL was −0.11 SOL. The final standings use a separate six-hour replay.
