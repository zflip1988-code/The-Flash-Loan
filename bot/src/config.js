const path = require("path");
const fs = require("fs");

// Load bot/.env first, then repo root .env as fallback (no-op when env vars are injected by Railway/Docker)
for (const candidate of [
  path.resolve(__dirname, "../.env"),
  path.resolve(__dirname, "../../.env"),
]) {
  if (fs.existsSync(candidate)) {
    try {
      require("dotenv").config({ path: candidate });
    } catch (_) {
      // dotenv optional if env is already populated
    }
  }
}

function splitList(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePositiveNumber(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid numeric env var ${name}: "${raw}"`);
  }
  return n;
}

function parseInteger(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid integer env var ${name}: "${raw}"`);
  }
  return n;
}

/**
 * Loads and validates watcher configuration from an environment object.
 * Accepts an explicit env object for unit testing.
 */
function loadConfig(env = process.env) {
  const dryRun = String(env.DRY_RUN || "").toLowerCase() === "true";

  // Infer network if not explicitly set
  let network = (env.NETWORK || "").trim().toLowerCase();
  if (!network) {
    if (env.POLYGON_WS_URL || env.POLYGON_RPC_URL) {
      network = "polygon";
    } else {
      network = "bsc";
    }
  }
  if (!["bsc", "polygon"].includes(network)) {
    throw new Error(`Unsupported NETWORK "${network}". Expected "bsc" or "polygon".`);
  }

  // Block subscription endpoints (Haehnchen WSS_BLOCKS + fallback aliases)
  let wssBlocks = splitList(env.WSS_BLOCKS);
  if (wssBlocks.length === 0) {
    const fallbacks = [
      env.POLYGON_WS_URL,
      env.POLYGON_RPC_URL,
      env.BSC_WS_URL,
      env.BSC_RPC_URL,
    ].filter(Boolean);
    wssBlocks = splitList(fallbacks.join(","));
  }
  if (wssBlocks.length === 0) {
    throw new Error(
      "Missing WSS_BLOCKS (comma-separated WebSocket, IPC, or HTTP RPC URLs). Check your .env file."
    );
  }

  // Transaction broadcast endpoints (default to WSS_BLOCKS like reference watcher.js)
  const txProviders = splitList(env.TX_PROVIDERS);
  const effectiveTxProviders = txProviders.length > 0 ? txProviders : [...wssBlocks];

  // Deployed Flashswap.sol address
  const contractAddress = (env.CONTRACT || env.FLASH_LOAN_ADDRESS || "").trim();
  if (!contractAddress) {
    throw new Error(
      "Missing CONTRACT address (deployed Flashswap.sol address). Deploy with `npm run deploy:flashswap` and set CONTRACT=0x..."
    );
  }

  // Private key (optional when DRY_RUN=true)
  const privateKey = (env.PRIVATE_KEY || "").trim();
  if (!dryRun && !privateKey) {
    throw new Error(
      "Missing PRIVATE_KEY. Set PRIVATE_KEY for live execution or set DRY_RUN=true for scan-only mode."
    );
  }

  const minProfitUsd = parsePositiveNumber(env.MIN_PROFIT_USD, 0.6, "MIN_PROFIT_USD");
  const gasPriceMultiplier = parsePositiveNumber(
    env.GAS_PRICE_MULTIPLIER,
    1.2212,
    "GAS_PRICE_MULTIPLIER"
  );
  const staticGasLimit = parseInteger(env.STATIC_GAS_LIMIT, 0, "STATIC_GAS_LIMIT");
  const blockDeadlineOffset = parseInteger(
    env.BLOCK_DEADLINE_OFFSET,
    2,
    "BLOCK_DEADLINE_OFFSET"
  );
  const maxExecutionWindowMs = parseInteger(
    env.MAX_EXECUTION_WINDOW_MS,
    1500,
    "MAX_EXECUTION_WINDOW_MS"
  );
  const heartbeatBlocks = parseInteger(env.HEARTBEAT_BLOCKS, 40, "HEARTBEAT_BLOCKS");
  const recoveryWindowMs = parseInteger(env.RECOVERY_WINDOW_MS, 500, "RECOVERY_WINDOW_MS");
  const pollIntervalMs = parseInteger(env.POLL_INTERVAL_MS, 1500, "POLL_INTERVAL_MS");

  const logFile =
    env.LOG_FILE === "none"
      ? null
      : (env.LOG_FILE || path.resolve(__dirname, "../../logs/log_arbitrage.txt")).trim();

  return {
    network,
    dryRun,
    wssBlocks,
    txProviders: effectiveTxProviders,
    contractAddress,
    privateKey,
    minProfitUsd,
    gasPriceMultiplier,
    staticGasLimit,
    blockDeadlineOffset,
    maxExecutionWindowMs,
    heartbeatBlocks,
    recoveryWindowMs,
    pollIntervalMs,
    logFile,
    pairsJson: env.PAIRS_JSON || "",
  };
}

module.exports = {
  loadConfig,
  splitList,
};
