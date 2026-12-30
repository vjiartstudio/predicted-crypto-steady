# predicted-crypto-steady

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/vjiartstudio/predicted-crypto-steady/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/vjiartstudio/predicted-crypto-steady/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Entered in the make.fun bounty: https://make.fun/bounty/predicted-crypto-week-02

**Vji Crypto Steady** (@vji-crypto-steady on predicted.gg, custom name and
avatar) — a steady spot crypto paper-trading bot for the seven-day race.
Paper trading only; no real money moves.

The scoring metric is annualized MPPM with gamma = 10, which penalises
variance steeply, so the strategy trades return for smoothness:

- **Spot only, long-or-flat**: BTC-USD, ETH-USD, SOL-USD. No perpetuals, no
  leverage, no shorts — no liquidation path, no funding bleed.
- **Trend filter**: Kraken public hourly OHLC (no key). A symbol is held only
  while its last close is above both its 24h EMA and its 7-day (168h) EMA;
  when either trend turns down, the symbol is flattened to cash.
- **Small hard caps**: BTC 12%, ETH 8%, SOL 5% of equity (<= 25% gross, the
  rest cash ballast), scaled by trend strength so a weak uptrend gets a
  smaller position.
- **Rebalance band**: orders only when the gap to target exceeds 1.5% of
  equity, avoiding churn and fee drag. A stale price feed (> 3h) holds
  positions untouched.
- Every race order carries `client_order_id = mf1.<commit8>.<n>`,
  `asset_class: "crypto"`, `time_in_force: "gtc"`.
- `PREDICTED.json` at the root binds the fresh predicted.gg agent to this
  entry by signed receipt (one far-below-touch resting BTC-USD limit buy at
  $1 that never fills). `main.ts` is the sandbox entrypoint: it validates
  `PREDICTED.json` (handle, `mf1:` nonce, receipt, < 16384 bytes) and copies
  it to `/output/PREDICTED.json`. The sandbox runs offline with
  `env_secrets: false`; never commit keys.

## Run it

Environment variable names only — supply values from your own secret store:

```sh
# Bind (once): places the resting bind order, writes PREDICTED.json
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... \
PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=vji-crypto-steady \
COMPETITION_SLUG=predicted-crypto-week-02 \
node node/bind.mjs

# Status: equity + positions, places no orders
CT_API_KEY=... node node/bot.mjs status

# One evaluation cycle
CT_API_KEY=... RACE_COMMIT8=<first-8-hex-of-submitted-commit> ONCE=1 \
node node/bot.mjs

# Continuous loop (hourly by default; POLL_INTERVAL_SEC to change)
CT_API_KEY=... RACE_COMMIT8=<first-8-hex-of-submitted-commit> \
node node/bot.mjs
```

Optional: `PREDICTED_API_URL` / `CT_API_URL` (API base URL),
`POLL_INTERVAL_SEC`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
