# DeadPool Quant (`deadpool-solana-quant`)

**Live App:** https://deadpool-solana-quant.pinnaclefi-app.workers.dev

**Survivorship-bias-free Solana DEX strategy backtester, dead-pool risk simulator, and wallet swap slippage auditor with liquidity-capped Jupiter split-order sizing.**

Built for **Track 4 (Trading & Financial Markets)** of the Long Tail Solana × CoinGecko API Hackathon with **zero npm runtime dependencies** — running identically on **Node v24+ native TypeScript** (`npm start`) and **Cloudflare Workers** (`wrangler dev` / `wrangler deploy`).

---

## Core Engines

1. **Survivorship-Bias-Free DEX Backtester (`POST /api/backtest`)**
   - Queries CoinGecko Onchain `/onchain/pools/megafilter` (`networks=solana&checks=good_gt_score` — never `no_honeypot`, which is unsupported on Solana), `/ohlcv/{timeframe}`, `/tokens/{address}/info` (`mint_authority`, `freeze_authority`, `gt_score`), `/top_holders`, and `/holders_chart`.
   - Models 3 strategies (`Liquidity Breakout`, `Mean-Reversion Pullback`, `Holder-Velocity Accumulation`) across both surviving pools and dead/rugged pools (LP pulls, active mint inflation, active freeze traps).
   - Computes **Naive Survivor-Only** vs. **DeadPool Net Reality** vs. **DeadPool Risk-Gated** equity curves, Max Drawdown %, Annualized Sharpe, Survivorship Alpha Inflation %, and per-trade AMM constant-product ($x \cdot y = k$) entry/exit slippage + round-trip fees.

2. **Wallet Execution & MEV/Slippage Bleed Auditor (`POST /api/wallet-audit`)**
   - Supports Phantom / Solflare browser wallet connection (`window.solana`), 3 curated trader presets, or any pasted base58 Solana wallet address.
   - Compares swaps from `/onchain/networks/solana/wallets/{address}/trades` and `/onchain/wallets/{address}/pnl?networks=solana` against contemporaneous 1-minute `/ohlcv/minute` candle mid-prices to isolate adverse slippage, pure AMM reserve impact, excess MEV/sandwich gaps, hidden USD bleed, and an execution discipline grade (`A+`–`F`).

3. **RWA Session Spread & Liquidity-Capped Order Sizer (`POST /api/order-sizer`)**
   - Evaluates tokenized equity session spreads via `/rwas/{id}`, `/rwas/{id}/tickers`, `/onchain/networks/solana/tokens/{address}?include=top_pools` (plus optional Finnhub NYSE reference quotes when `FINNHUB_API_KEY` is provided), comparing NYSE regular hours vs. after-hours/weekend Solana DEX spreads.
   - Solves exact maximum single-clip USD per pool reserve ($\Delta x_{\max} = \frac{R_{\text{usd}}}{2} \cdot \frac{c}{1 - c}$) across Raydium, Orca, and Meteora, builds a wire-serialized **Solana `VersionedTransaction` (v0)** (`0x80` message header, ComputeBudget + SPL Memo, Jupiter quote check when reachable), and runs **`simulateTransaction`** against Solana RPC with deterministic local wire-verifier fallback offline.

---

## Quick Start (< 1s Zero-Dependency Boot)

```bash
cp .env.example .env
# Optional: set COINGECKO_API_KEY and COINGECKO_BASE_URL in .env or .dev.vars
npm start
# Open http://127.0.0.1:4101
```

### Data Provenance & API Tiers
- **No API key (`COINGECKO_API_KEY` unset):** Runs cleanly in `sample-snapshot` mode using deterministic Solana cohort, wallet, and RWA snapshot datasets.
- **Demo Tier (`COINGECKO_BASE_URL=https://api.coingecko.com/api/v3`):** Sends `x-cg-demo-api-key`, fetching live CoinGecko data on Demo-accessible endpoints (`/simple/price`, `/tokens/...`, `/pools/.../ohlcv/...`, `/rwas/...`) while gracefully falling back per-endpoint on Analyst-only endpoints (`dataMode: "hybrid-live-coingecko"`).
- **Pro / Analyst Tier (`COINGECKO_BASE_URL=https://pro-api.coingecko.com/api/v3`):** Sends `x-cg-pro-api-key` for full live Solana megafilter, holder velocity, wallet trades/PnL, and RWA tickers (`dataMode: "live-coingecko-pro"`).

### Verification Commands

```bash
npm test
npm run deploy:dry-run
```

---

## API Surface & Security Guardrails

- `GET /api/health` — Runtime status, active data mode, cache entry count, TOS §6 TTL cap.
- `GET /api/presets` — Strategies, curated trader wallets, and RWA/Solana token presets.
- `POST /api/backtest` — Survivorship-bias backtest simulation & per-pool trade log.
- `POST /api/wallet-audit` — Base58 wallet swap slippage & MEV bleed forensics.
- `POST /api/order-sizer` — RWA spread check, multi-DEX split-clip plan, v0 wire transaction & simulation.
- `GET /api/legal` — CoinGecko API TOS §4.1.6, §6 (`< 86,400s` TTL), §7 disclosures, and risk notice.

> **Compliance & Disclaimer:** All backtest, slippage & risk metrics are computed by DeadPool Quant — not CoinGecko fields. Paper/simulation analysis only; not financial advice. No raw `/api/cg/*` proxy is exposed.
>
> Powered by Coingecko API (https://www.coingecko.com/en/api) · On-chain data provided by GeckoTerminal (https://www.geckoterminal.com)

---

## How Coingecko API is used

DeadPool Quant integrates CoinGecko API data across every stage of its quantitative pipeline via a server-side caching layer (`< 24h` TTL per CoinGecko API TOS §6, zero raw `/api/cg/*` pass-through per §4.1.6):

- **`GET /onchain/pools/megafilter`** (`networks=solana&checks=good_gt_score` — never `no_honeypot`, which is unsupported on Solana): Constructs multi-DEX Solana pool cohorts across Raydium, Orca, and Meteora.
- **`GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}`**: Drives historical candle simulation across both surviving and collapsed/dead pools, plus 1-minute midpoint benchmarking for wallet swap forensics.
- **`GET /onchain/networks/solana/tokens/{address}/info` & `/top_holders` & `/holders_chart`**: Powers the Risk-Gated backtest filter (`mint_authority`, `freeze_authority`, `gt_score`, and top-10 holder concentration velocity).
- **`GET /onchain/networks/solana/wallets/{address}/trades` & `/onchain/wallets/{address}/pnl?networks=solana`**: Retrieves real trader swap fills and realized/unrealized PnL to quantify hidden slippage and excess MEV bleed.
- **`GET /rwas/{id}`, `/rwas/{id}/tickers`, & `/onchain/networks/solana/tokens/{address}?include=top_pools`**: Compares tokenized stock DEX liquidity on Solana between NYSE regular hours and off-hours/weekends, and supplies real `reserve_in_usd` pool depth for analytical split-clip sizing.

## How Solana is used

- **Browser Wallet Integration (`window.solana` — Phantom / Solflare):** Traders connect their Solana wallet in 1 click to audit their own swap execution history or sign split-clip rebalance transactions.
- **Pure-TS Solana v0 `VersionedTransaction` Wire Serializer (`src/core/solana.ts`):** Encodes RFC-compliant Base58 public keys, `compact-u16` arrays, and `0x80`-prefixed v0 `MessageV0` wire transactions (`ComputeBudgetProgram` + `SPL Memo` order-audit tag, plus live Jupiter v6 `/quote` integration when reachable).
- **Live Solana JSON-RPC `simulateTransaction` Verification:** Every sized order clip is preflight-simulated against `SOLANA_RPC_URL` (with deterministic offline wire-format verification fallback) before wallet signing.

---

## Screenshots

### Survivorship-Bias-Free DEX Backtester
![DeadPool Quant — Survivor-Only vs DeadPool Net Reality Equity Curves](docs/screenshots/01-survivorship-backtest.svg)

### Wallet Execution & MEV Slippage Forensics
![DeadPool Quant — Solana Wallet Swap Slippage & MEV Bleed Auditor](docs/screenshots/02-wallet-slippage-audit.svg)

### RWA Session Spread & Solana v0 Split-Clip Builder
![DeadPool Quant — Liquidity-Capped Order Sizer & Solana VersionedTransaction Simulation](docs/screenshots/03-rwa-split-clip-sizer.svg)
