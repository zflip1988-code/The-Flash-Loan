# Railway Deployment Guide

Deploy the Flashswap Arbitrage Watcher Bot (modeled on `Haehnchen/uniswap-arbitrage-flash-swap`) to Railway for 24/7 monitoring and execution.

---

## 1. Deploy `Flashswap.sol`

Deploy the minimal flash-swap contract to your target chain first (this also syncs `bot/abis/flashswapv2.json`):

```bash
# BSC Mainnet
npm run deploy:flashswap:bsc

# Polygon Mainnet
npm run deploy:flashswap:polygon
```

Copy the deployed contract address for `CONTRACT` below.

---

## 2. Create a Railway project

1. Go to [railway.app](https://railway.app) → **New Project**
2. Choose **Deploy from GitHub repo**
3. Select `zflip1988-code/The-Flash-Loan`
4. Railway will auto-detect `Dockerfile` and `railway.toml`

---

## 3. Set environment variables

In Railway dashboard → your service → **Variables** tab, add:

### Required (scan-only mode)
| Variable | Value |
|----------|-------|
| `NETWORK` | `bsc` or `polygon` |
| `WSS_BLOCKS` | Comma-separated private WebSocket/RPC URLs (e.g. `wss://node1...,wss://node2...`) |
| `CONTRACT` | Deployed `Flashswap.sol` contract address |
| `DRY_RUN` | `true` (scan-only, logs opportunities without broadcasting) |

### Required for live execution (when ready)
| Variable | Value |
|----------|-------|
| `PRIVATE_KEY` | Your wallet private key |
| `DRY_RUN` | `false` (or remove this variable) |

### Optional tuning
| Variable | Default | Purpose |
|----------|---------|---------|
| `TX_PROVIDERS` | `WSS_BLOCKS` | Separate comma-separated endpoints for parallel tx broadcast fanout |
| `MIN_PROFIT_USD` | `0.6` | Minimum net USD profit after gas |
| `GAS_PRICE_MULTIPLIER` | `1.2212` | Gas price boost factor (+22.12%) |
| `STATIC_GAS_LIMIT` | `0` | Set e.g. `400000` to skip `estimateGas()` latency |
| `BLOCK_DEADLINE_OFFSET` | `2` | Block deadline (`block.number + N`) passed to `start()` |
| `MAX_EXECUTION_WINDOW_MS` | `1500` | Abort tx if block processing exceeds this window |
| `PAIRS_JSON` | built-in presets | Custom JSON array of trading pairs |

> Never commit `PRIVATE_KEY` to the repo. Railway Variables are encrypted at rest.

---

## 4. Deploy & Verify

Click **Deploy** — Railway will:
1. Build the Docker image (production `bot/` dependencies only)
2. Start the bot with `node watcher.js`
3. Auto-restart on crash (up to 10 retries per `railway.toml`)
