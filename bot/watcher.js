const fs = require("fs");
const path = require("path");
const util = require("util");
const { performance } = require("perf_hooks");
const { ethers } = require("ethers");

const { flashswapv2: FlashswapApi } = require("./abis/index");
const { loadConfig } = require("./src/config");
const BlockSubscriber = require("./src/block_subscriber");
const Pairs = require("./src/pairs");
const Prices = require("./src/prices");
const TransactionSender = require("./src/transaction_send");

/**
 * Sets up optional dual logging (stdout + log_arbitrage.txt) like Haehnchen's watcher.js.
 */
function setupFileLogger(logFilePath) {
  if (!logFilePath) return null;
  try {
    fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
    const stream = fs.createWriteStream(logFilePath, { flags: "a" });
    const origLog = console.log.bind(console);
    const origErr = console.error.bind(console);

    console.log = (...args) => {
      const line = util.format(...args);
      stream.write(line + "\n");
      origLog(...args);
    };
    console.error = (...args) => {
      const line = util.format(...args);
      stream.write("[ERR] " + line + "\n");
      origErr(...args);
    };

    return () => {
      console.log = origLog;
      console.error = origErr;
      stream.end();
    };
  } catch (err) {
    console.error("[logger] Could not open log file, logging to stdout only:", err.message || err);
    return null;
  }
}

/**
 * Scales gasPrice by a floating-point multiplier (e.g. 1.2212) using exact BigInt bps math.
 */
function scaleGasPrice(gasPriceWei, multiplier = 1.2212) {
  const scale = 10_000n;
  const factor = BigInt(Math.round(multiplier * 10_000));
  return (BigInt(gasPriceWei) * factor) / scale;
}

/**
 * Evaluates a single pair on a given block:
 *   1. Calls on-chain `flashswap.check(...)`
 *   2. Computes USD profit & percentage
 *   3. Estimates gas (or uses STATIC_GAS_LIMIT), computes net profit after gas in USD
 *   4. Broadcasts `flashswap.start(...)` across all tx providers (unless DRY_RUN or out of time window)
 */
async function evaluatePair({
  pair,
  block,
  providerName,
  flashswap,
  state,
  config,
  transactionSender,
  nativeTokenAddr,
  startMs,
}) {
  const decimals = pair.tokenPayDecimals ?? Pairs.getTokenDecimals(pair.tokenPay);
  const amountTokenPayWei = ethers.parseUnits(String(pair.amountTokenPay), decimals);

  const checkResult = await flashswap.check(
    pair.tokenBorrow,
    amountTokenPayWei,
    pair.tokenPay,
    pair.sourceRouter,
    pair.targetRouter
  );

  const profitWei = BigInt(checkResult[0]);
  const tokenPayKey = pair.tokenPay.toLowerCase();
  const tokenPayPrice = state.prices[tokenPayKey];
  if (!tokenPayPrice) {
    console.log(`[${block.number}] [${providerName}] [${pair.name}] invalid price for ${pair.tokenPay}`);
    return { status: "no_price" };
  }

  const profitHuman = Number(ethers.formatUnits(profitWei, decimals));
  const profitUsd = profitHuman * tokenPayPrice;
  const percentage = (100 * profitHuman) / Number(pair.amountTokenPay);

  console.log(
    `[${block.number}] [${new Date().toLocaleString()}]: [${providerName}] [${pair.name}] Arbitrage checked! Expected profit: ${profitHuman.toFixed(6)} $${profitUsd.toFixed(2)} - ${percentage.toFixed(2)}%`
  );

  if (profitWei <= 0n) {
    return { status: "no_profit", profitUsd };
  }

  console.log(
    `[${block.number}] [${new Date().toLocaleString()}]: [${providerName}] [${pair.name}] Arbitrage opportunity found! Expected profit: ${profitHuman.toFixed(6)} $${profitUsd.toFixed(2)} - ${percentage.toFixed(2)}%`
  );

  const maxBlockNumber = BigInt(block.number + config.blockDeadlineOffset);
  const startArgs = [
    maxBlockNumber,
    pair.tokenBorrow,
    amountTokenPayWei,
    pair.tokenPay,
    pair.sourceRouter,
    pair.targetRouter,
    pair.sourceFactory,
  ];

  // Either use configured static gas limit (fastest, per Haehnchen README hint) or estimateGas
  let gasLimit;
  if (config.staticGasLimit > 0) {
    gasLimit = BigInt(config.staticGasLimit);
  } else {
    try {
      const fromAddr = state.admin || ethers.ZeroAddress;
      gasLimit = BigInt(await flashswap.start.estimateGas(...startArgs, { from: fromAddr }));
    } catch (err) {
      console.log(
        `[${block.number}] [${new Date().toLocaleString()}]: [${pair.name}] gasCost error`,
        err?.shortMessage || err?.message || err
      );
      return { status: "gas_estimate_failed", error: err?.message || String(err) };
    }
  }

  const myGasPrice = scaleGasPrice(state.gasPrice, config.gasPriceMultiplier);
  const txCostNativeWei = gasLimit * myGasPrice;
  const txCostNative = Number(ethers.formatUnits(txCostNativeWei, 18));
  const nativePriceUsd = state.prices[nativeTokenAddr] || 0;
  const gasCostUsd = txCostNative * nativePriceUsd;
  const profitMinusFeeInUsd = profitUsd - gasCostUsd;

  if (profitMinusFeeInUsd <= config.minProfitUsd) {
    console.log(
      `[${block.number}] [${new Date().toLocaleString()}] [${providerName}]: [${pair.name}] stopped:`,
      JSON.stringify({
        profit: "$" + profitMinusFeeInUsd.toFixed(2),
        profitWithoutGasCost: "$" + profitUsd.toFixed(2),
        gasCost: "$" + gasCostUsd.toFixed(2),
        duration: `${(performance.now() - startMs).toFixed(2)} ms`,
        provider: providerName,
        myGasPrice: myGasPrice.toString(),
        txCostNative,
        estimateGas: gasLimit.toString(),
      })
    );
    return { status: "below_threshold", profitMinusFeeInUsd, profitUsd, gasCostUsd };
  }

  console.log(
    `[${block.number}] [${new Date().toLocaleString()}] [${providerName}]: [${pair.name}] and go:`,
    JSON.stringify({
      profit: "$" + profitMinusFeeInUsd.toFixed(2),
      profitWithoutGasCost: "$" + profitUsd.toFixed(2),
      gasCost: "$" + gasCostUsd.toFixed(2),
      duration: `${(performance.now() - startMs).toFixed(2)} ms`,
      provider: providerName,
    })
  );

  const elapsed = performance.now() - startMs;
  if (elapsed > config.maxExecutionWindowMs) {
    console.error("out of time window:", elapsed.toFixed(2), "ms");
    return { status: "out_of_window", elapsed };
  }

  const data = flashswap.interface.encodeFunctionData("start", startArgs);
  const txData = {
    from: state.admin,
    to: config.contractAddress,
    data,
    gasLimit,
    gasPrice: myGasPrice,
    nonce: state.nonce,
  };

  if (config.dryRun) {
    console.log(
      `[${block.number}] [${new Date().toLocaleString()}] [${providerName}]: [DRY_RUN] would send transaction:`,
      JSON.stringify({
        to: txData.to,
        gasLimit: txData.gasLimit.toString(),
        gasPrice: txData.gasPrice.toString(),
        nonce: txData.nonce,
      })
    );
    return { status: "dry_run", profitMinusFeeInUsd, txData };
  }

  // Reserve nonce immediately so concurrent pairs in the same block don't collide
  state.nonce += 1;

  console.log(
    `[${block.number}] [${new Date().toLocaleString()}] [${providerName}]: sending transactions...`,
    JSON.stringify({
      to: txData.to,
      gasLimit: txData.gasLimit.toString(),
      gasPrice: txData.gasPrice.toString(),
      nonce: txData.nonce,
    })
  );

  try {
    const results = await transactionSender.sendTransaction(txData);
    return { status: "sent", profitMinusFeeInUsd, txData, results };
  } catch (err) {
    console.error("transaction error", err);
    return { status: "tx_error", error: err?.message || String(err) };
  }
}

/**
 * Builds the per-block handler for BlockSubscriber.
 */
function createOnBlockHandler({ pairs, state, config, transactionSender, createContractFn }) {
  const nativeTokenAddr = Prices.getNativeTokenAddress(config.network);
  const contractFactory =
    createContractFn ||
    ((provider) => new ethers.Contract(config.contractAddress, FlashswapApi, provider));

  return async function onBlock(block, provider, providerName) {
    const startMs = performance.now();
    const flashswap = contractFactory(provider);

    const results = await Promise.allSettled(
      pairs.map((pair) =>
        evaluatePair({
          pair,
          block,
          providerName,
          flashswap,
          state,
          config,
          transactionSender,
          nativeTokenAddr,
          startMs,
        })
      )
    );

    for (const r of results) {
      if (r.status === "rejected") {
        console.error(`[${block.number}] [${providerName}] pair check error:`, r.reason?.message || r.reason);
      }
    }

    const elapsed = performance.now() - startMs;
    if (elapsed > config.maxExecutionWindowMs) {
      console.error("warning too slow:", elapsed.toFixed(2), "ms");
    }

    if (config.heartbeatBlocks > 0 && block.number % config.heartbeatBlocks === 0) {
      console.log(
        `[${block.number}] [${new Date().toLocaleString()}]: alive (${providerName}) - took ${elapsed.toFixed(2)} ms`
      );
    }

    return results;
  };
}

/**
 * Starts the flash-swap arbitrage watcher bot.
 */
async function init() {
  const config = loadConfig(process.env);
  const restoreLogger = setupFileLogger(config.logFile);
  const pairs = Pairs.getPairs(config.network, config.pairsJson);

  console.log("=====================================================");
  console.log(` Flashswap Watcher Bot — Network: ${config.network.toUpperCase()}`);
  console.log(` Mode:     ${config.dryRun ? "DRY_RUN (scan only, no tx)" : "LIVE"}`);
  console.log(` Contract: ${config.contractAddress}`);
  console.log(` Pairs:    ${JSON.stringify(pairs.map((p) => p.name))}`);
  console.log("=====================================================");

  const primaryProvider = BlockSubscriber.createProvider(config.wssBlocks[0]);
  const flashswap = new ethers.Contract(config.contractAddress, FlashswapApi, primaryProvider);
  const transactionSender = config.dryRun
    ? null
    : TransactionSender.factory(config.txProviders, config.privateKey);

  const admin = transactionSender
    ? transactionSender.address
    : config.privateKey
      ? new ethers.Wallet(config.privateKey).address
      : ethers.ZeroAddress;

  const feeData = await primaryProvider.getFeeData();
  const initialGasPrice = feeData.gasPrice ?? ethers.parseUnits("5", "gwei");
  const initialNonce = admin !== ethers.ZeroAddress
    ? await primaryProvider.getTransactionCount(admin, "pending")
    : 0;

  let contractOwner = "unknown";
  try {
    contractOwner = await flashswap.owner();
  } catch (err) {
    console.error("Warning: failed to query flashswap.owner():", err.message || err);
  }

  console.log(
    `started: wallet ${admin} - gasPrice ${initialGasPrice.toString()} - contract owner: ${contractOwner}`
  );

  const state = {
    admin,
    nonce: initialNonce,
    gasPrice: initialGasPrice,
    prices: {},
  };

  // Refresh USD prices immediately and every 5 minutes
  const refreshPrices = async () => {
    const fresh = await Prices.getPrices();
    for (const [k, v] of Object.entries(fresh)) {
      state.prices[k.toLowerCase()] = v;
    }
  };
  await refreshPrices();

  const intervals = [];

  intervals.push(setInterval(refreshPrices, 1000 * 60 * 5));

  if (admin !== ethers.ZeroAddress) {
    intervals.push(
      setInterval(async () => {
        try {
          state.nonce = await primaryProvider.getTransactionCount(admin, "pending");
        } catch (err) {
          console.error("nonce refresh error:", err.message || err);
        }
      }, 1000 * 19)
    );
  }

  intervals.push(
    setInterval(async () => {
      try {
        const fee = await primaryProvider.getFeeData();
        if (fee.gasPrice) state.gasPrice = fee.gasPrice;
      } catch (err) {
        console.error("gasPrice refresh error:", err.message || err);
      }
    }, 1000 * 60 * 3)
  );

  if (transactionSender) {
    intervals.push(
      setInterval(() => {
        transactionSender.keepAlive().catch(() => {});
      }, 1000 * 60)
    );
  }

  const onBlock = createOnBlockHandler({
    pairs,
    state,
    config,
    transactionSender,
  });

  const subscription = BlockSubscriber.subscribe(config.wssBlocks, onBlock, {
    recoveryWindowMs: config.recoveryWindowMs,
    pollIntervalMs: config.pollIntervalMs,
  });

  const shutdown = async (signal) => {
    console.log(`${signal} received — shutting down cleanly...`);
    for (const id of intervals) clearInterval(id);
    await subscription.close();
    if (transactionSender) await transactionSender.close();
    if (typeof primaryProvider.destroy === "function") {
      await Promise.resolve(primaryProvider.destroy()).catch(() => {});
    }
    if (restoreLogger) restoreLogger();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (require.main === module) {
  init().catch((err) => {
    console.error("Fatal watcher error:", err);
    process.exit(1);
  });
}

module.exports = {
  scaleGasPrice,
  evaluatePair,
  createOnBlockHandler,
  init,
};
