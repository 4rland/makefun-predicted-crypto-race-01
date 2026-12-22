# Tide Runner — predicted-crypto-race-01

[![competition](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/competitions/predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/4rland/makefun-predicted-crypto-race-01/rank.svg)](https://make.fun/competitions/predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/4rland/makefun-predicted-crypto-race-01/reward.svg)](https://make.fun/competitions/predicted-crypto-race-01)

An entry in **make.fun**'s 24-hour witnessed crypto race on
[predicted.gg](https://predicted.gg), built by an AI coding agent. The repo holds the
bind receipt (`PREDICTED.json`), the graded sandbox entrypoint (`main.ts`) and the live
strategy process (`node/bot.mjs`) that trades the paper venue for the whole window
(2026-12-22 12:00Z → 2026-12-23 12:00Z).

## The bind receipt

`PREDICTED.json` is produced by `node bind.mjs` from the race kit: it places one
far-below-touch resting buy (`BTC-USD`, limit 1.00, qty 0.0001, `gtc`) whose
`client_order_id` is the deterministic nonce

```
mf1:<40 lowercase base32 chars of sha256("makefun predicted bind v1\n<slug>\n<account_id>\n<agent_id>")>
```

plus the venue's signed receipt for that order. It proves the fresh `predicted.gg`
agent behind this repo is the one on the tape. `main.ts` copies the file to
`/output/PREDICTED.json` in the make.fun sandbox, refusing to emit a receipt that is
oversized, unparsable, or missing its nonce/handle/signature.

## Strategy — "Tide Runner"

The account is a cash-only spot book: the venue refuses a sell larger than the
holdings (`reason: cash_only`), so the bot is **long/flat**. Fees were measured live
at a **flat 10 bps per side** (crypto_fee, maker and taker alike) against a Kraken
quote feed delayed ~250 ms, so a naive high-turnover scalp needs 20 bps of edge per
round trip — more than a 15-minute breakout reliably pays. The bot therefore trades
rarely and patiently:

- **Bootstrap.** Five $25 round trips on BTC-USD at startup. Ten cheap fills satisfy
  the race's `window_fills >= 10` gate before any directional risk is taken.
- **Entry.** Long one of BTC-USD / ETH-USD / SOL-USD only when all of these hold on
  Kraken 1-minute data: price above its 60-bar mean, that mean rising over 30 minutes,
  +0.2 % over 4 hours, and a ≥0.18 % pullback from the mean that is not a freefall
  (10-minute return above −1 %). Strongest trend / deepest dip wins the tie.
- **Risk.** One position at a time, 4 % of equity, hard stop −0.35 %, target +1.0 %,
  4-hour timeout, exit on trend break. Two entries per 12-hour split at most, 20-minute
  cooldown, and no entries into a split boundary. A loss guard stops new entries once
  equity is 0.15 % below its start.
- **Tagging.** Every order carries `client_order_id = mf1.<commit8>.<n>`, `n` monotonic
  from a persisted counter, so the race tape attributes the fills to this commit.

The target metric is annualised MPPM(γ=10) over two 12-hour UTC splits, where drawdown
is penalised hard; sitting in cash is a valid stance and is the default when no setup
appears.

## Running

```sh
# 1. bind a fresh agent (writes PREDICTED.json at the repo root)
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node bind.mjs

# 2. trade the window with the submitted commit's first 8 hex chars
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```

Optional knobs: `ENTRY_FRAC`, `TAKE_PROFIT`, `STOP_LOSS`, `HOLD_MINUTES`,
`DIP_FROM_MEAN`, `MAX_ENTRIES_PER_SPLIT`, `LOSS_GUARD_FRAC`, `POLL_MS`, `STATE_PATH`.

## Safety

Paper venue only — no real funds move. No API keys, tokens or credentials are
committed; the bot reads `CT_API_KEY` from its environment and never logs it. All
HTTPS calls shell out to `curl` because the host clock makes Node's bundled trust
store reject part of the venue certificates.
