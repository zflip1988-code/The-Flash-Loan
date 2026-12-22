const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

const { loadConfig } = require("../src/config");
const Pairs = require("../src/pairs");
const Prices = require("../src/prices");
const BlockSubscriber = require("../src/block_subscriber");
const TransactionSender = require("../src/transaction_send");
const { flashswapv2: FlashswapApi } = require("../abis/index");
const { scaleGasPrice, evaluatePair, createOnBlockHandler } = require("../watcher");

const TEST_PRIVATE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const TEST_CONTRACT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

describe("config.js", () => {
  it("loads BSC config matching Haehnchen env vars", () => {
    const cfg = loadConfig({
      WSS_BLOCKS: "wss://node1.example.com,wss://node2.example.com",
      CONTRACT: TEST_CONTRACT,
      PRIVATE_KEY: TEST_PRIVATE_KEY,
    });
    assert.equal(cfg.network, "bsc");
    assert.equal(cfg.dryRun, false);
    assert.deepEqual(cfg.wssBlocks, ["wss://node1.example.com", "wss://node2.example.com"]);
    assert.deepEqual(cfg.txProviders, ["wss://node1.example.com", "wss://node2.example.com"]);
    assert.equal(cfg.minProfitUsd, 0.6);
    assert.equal(cfg.gasPriceMultiplier, 1.2212);
    assert.equal(cfg.blockDeadlineOffset, 2);
  });

  it("infers polygon network and allows DRY_RUN=true without PRIVATE_KEY", () => {
    const cfg = loadConfig({
      POLYGON_WS_URL: "wss://polygon-mainnet.g.alchemy.com/v2/demo",
      FLASH_LOAN_ADDRESS: TEST_CONTRACT,
      DRY_RUN: "true",
      STATIC_GAS_LIMIT: "450000",
    });
    assert.equal(cfg.network, "polygon");
    assert.equal(cfg.dryRun, true);
    assert.equal(cfg.privateKey, "");
    assert.equal(cfg.staticGasLimit, 450000);
  });

  it("throws descriptive errors when required vars are missing", () => {
    assert.throws(() => loadConfig({}), /Missing WSS_BLOCKS/);
    assert.throws(
      () => loadConfig({ WSS_BLOCKS: "wss://node.example.com" }),
      /Missing CONTRACT/
    );
    assert.throws(
      () => loadConfig({ WSS_BLOCKS: "wss://node.example.com", CONTRACT: TEST_CONTRACT }),
      /Missing PRIVATE_KEY/
    );
  });
});

describe("pairs.js", () => {
  it("returns directional BSC and Polygon presets with accurate decimals", () => {
    const bscPairs = Pairs.getPairs("bsc");
    assert.ok(bscPairs.length >= 2);
    assert.equal(bscPairs[0].tokenPayDecimals, 18);

    const polyPairs = Pairs.getPairs("polygon");
    const usdcPayPair = polyPairs.find(
      (p) => p.tokenPay.toLowerCase() === Pairs.TOKENS.polygon.USDC.toLowerCase()
    );
    assert.ok(usdcPayPair, "expected a Polygon pair paying in USDC");
    assert.equal(usdcPayPair.tokenPayDecimals, 6);
  });

  it("parses custom PAIRS_JSON overrides", () => {
    const custom = JSON.stringify([
      {
        name: "CUSTOM pair",
        tokenBorrow: Pairs.TOKENS.bsc.BUSD,
        amountTokenPay: 5,
        tokenPay: Pairs.TOKENS.bsc.WBNB,
        sourceRouter: Pairs.DEXES.bsc.pancake.router,
        targetRouter: Pairs.DEXES.bsc.biswap.router,
        sourceFactory: Pairs.DEXES.bsc.pancake.factory,
      },
    ]);
    const pairs = Pairs.getPairs("bsc", custom);
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].name, "CUSTOM pair");
    assert.equal(pairs[0].tokenPayDecimals, 18);
  });
});

describe("prices.js", () => {
  it("maps CoinGecko response onto both BSC and Polygon token addresses", async () => {
    const fakeFetch = async () => ({
      ok: true,
      json: async () => ({
        binancecoin: { usd: 620 },
        "polygon-ecosystem-token": { usd: 0.48 },
        ethereum: { usd: 3100 },
        bitcoin: { usd: 92000 },
        tether: { usd: 1 },
        "usd-coin": { usd: 1 },
        "binance-usd": { usd: 1 },
        dai: { usd: 1 },
      }),
    });

    const prices = await Prices.getPrices(fakeFetch);
    assert.equal(prices[Pairs.TOKENS.bsc.WBNB.toLowerCase()], 620);
    assert.equal(prices[Pairs.TOKENS.polygon.WMATIC.toLowerCase()], 0.48);
    assert.equal(prices[Pairs.TOKENS.polygon.USDC.toLowerCase()], 1);
  });

  it("falls back safely when CoinGecko fails", async () => {
    const failingFetch = async () => {
      throw new Error("network down");
    };
    const prices = await Prices.getPrices(failingFetch);
    assert.ok(prices[Prices.getNativeTokenAddress("bsc")] > 0);
    assert.ok(prices[Prices.getNativeTokenAddress("polygon")] > 0);
  });
});

describe("block_subscriber.js", () => {
  it("implements first-win deduplication with 500ms recovery window", () => {
    let now = 1000;
    const shouldProcess = BlockSubscriber.createBlockDeduplicator(500, () => now);

    assert.equal(shouldProcess(100), true); // first seen
    now = 1200; // +200ms within 500ms window
    assert.equal(shouldProcess(100), true); // allowed by recovery window
    now = 1600; // +600ms past 500ms window
    assert.equal(shouldProcess(100), false); // rejected late duplicate
    assert.equal(shouldProcess(99), false); // rejected stale block
    assert.equal(shouldProcess(101), true); // next block accepted
  });

  it("extracts readable provider names", () => {
    assert.equal(BlockSubscriber.getProviderName("/var/run/geth.ipc"), "ipc");
    assert.equal(BlockSubscriber.getProviderName("wss://bsc-ws-node.nariox.org:443"), "bsc-ws-node.nariox.org");
  });
});

describe("transaction_send.js", () => {
  it("signs once and broadcasts concurrently to all providers, handling benign duplicates", async () => {
    const broadcasts = [];
    const mockProviderA = {
      getNetwork: async () => ({ chainId: 56n }),
      broadcastTransaction: async (raw) => {
        broadcasts.push({ name: "A", raw });
        return { hash: "0xabc123" };
      },
      getBlockNumber: async () => 12345,
    };
    const mockProviderB = {
      getNetwork: async () => ({ chainId: 56n }),
      broadcastTransaction: async (raw) => {
        broadcasts.push({ name: "B", raw });
        throw new Error("already known");
      },
      getBlockNumber: async () => 12345,
    };

    const sender = TransactionSender.factory([], TEST_PRIVATE_KEY, {
      already: [mockProviderA, mockProviderB],
      chainId: 56n,
    });

    const results = await sender.sendTransaction({
      to: TEST_CONTRACT,
      data: "0x",
      gasLimit: 350_000n,
      gasPrice: ethers.parseUnits("6", "gwei"),
      nonce: 7,
    });

    assert.equal(broadcasts.length, 2);
    // Signed once — both providers receive identical raw signed transaction bytes
    assert.equal(broadcasts[0].raw, broadcasts[1].raw);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].hash, "0xabc123");
    assert.equal(results[1].ok, false);
    assert.equal(results[1].benign, true);
  });
});

describe("watcher.js", () => {
  const iface = new ethers.Interface(FlashswapApi);
  const sampleBscPair = Pairs.getPairs("bsc")[0];

  function makeMockFlashswap(profitWei, estimatedGas = 300_000n) {
    const startFn = () => {};
    startFn.estimateGas = async () => estimatedGas;
    return {
      interface: iface,
      check: async () => [profitWei, ethers.parseEther("5000")],
      start: startFn,
    };
  }

  it("scales gasPrice accurately using BigInt bps math", () => {
    const scaled = scaleGasPrice(5_000_000_000n, 1.2212);
    assert.equal(scaled, 6_106_000_000n);
  });

  it("skips unprofitable pairs without estimating gas", async () => {
    let estimated = false;
    const flashswap = {
      interface: iface,
      check: async () => [-ethers.parseEther("0.01"), ethers.parseEther("5000")],
      start: { estimateGas: async () => { estimated = true; return 300_000n; } },
    };

    const res = await evaluatePair({
      pair: sampleBscPair,
      block: { number: 1000 },
      providerName: "test-node",
      flashswap,
      state: {
        admin: ethers.ZeroAddress,
        nonce: 0,
        gasPrice: ethers.parseUnits("5", "gwei"),
        prices: { [Pairs.TOKENS.bsc.WBNB.toLowerCase()]: 600 },
      },
      config: {
        contractAddress: TEST_CONTRACT,
        dryRun: true,
        minProfitUsd: 0.6,
        gasPriceMultiplier: 1.2212,
        staticGasLimit: 0,
        blockDeadlineOffset: 2,
        maxExecutionWindowMs: 1500,
      },
      transactionSender: null,
      nativeTokenAddr: Pairs.TOKENS.bsc.WBNB.toLowerCase(),
      startMs: performance.now(),
    });

    assert.equal(res.status, "no_profit");
    assert.equal(estimated, false);
  });

  it("stops when net profit after gas is below MIN_PROFIT_USD", async () => {
    // Gross profit: 0.002 BNB * $600 = $1.20; Gas: 300k * 6.106 gwei * $600 ≈ $1.10 -> net ~$0.10 < $0.60
    const res = await evaluatePair({
      pair: sampleBscPair,
      block: { number: 1000 },
      providerName: "test-node",
      flashswap: makeMockFlashswap(ethers.parseEther("0.002"), 300_000n),
      state: {
        admin: ethers.ZeroAddress,
        nonce: 0,
        gasPrice: ethers.parseUnits("5", "gwei"),
        prices: { [Pairs.TOKENS.bsc.WBNB.toLowerCase()]: 600 },
      },
      config: {
        contractAddress: TEST_CONTRACT,
        dryRun: false,
        minProfitUsd: 0.6,
        gasPriceMultiplier: 1.2212,
        staticGasLimit: 0,
        blockDeadlineOffset: 2,
        maxExecutionWindowMs: 1500,
      },
      transactionSender: { sendTransaction: async () => { throw new Error("should not send"); } },
      nativeTokenAddr: Pairs.TOKENS.bsc.WBNB.toLowerCase(),
      startMs: performance.now(),
    });

    assert.equal(res.status, "below_threshold");
  });

  it("logs but does not broadcast in DRY_RUN mode", async () => {
    const state = {
      admin: ethers.ZeroAddress,
      nonce: 5,
      gasPrice: ethers.parseUnits("5", "gwei"),
      prices: { [Pairs.TOKENS.bsc.WBNB.toLowerCase()]: 600 },
    };

    const res = await evaluatePair({
      pair: sampleBscPair,
      block: { number: 1000 },
      providerName: "test-node",
      flashswap: makeMockFlashswap(ethers.parseEther("0.05"), 300_000n), // $30 gross
      state,
      config: {
        contractAddress: TEST_CONTRACT,
        dryRun: true,
        minProfitUsd: 0.6,
        gasPriceMultiplier: 1.2212,
        staticGasLimit: 0,
        blockDeadlineOffset: 2,
        maxExecutionWindowMs: 1500,
      },
      transactionSender: null,
      nativeTokenAddr: Pairs.TOKENS.bsc.WBNB.toLowerCase(),
      startMs: performance.now(),
    });

    assert.equal(res.status, "dry_run");
    assert.equal(state.nonce, 5); // nonce untouched in dry run
  });

  it("encodes Flashswap.start() and fans out tx in live mode, incrementing nonce", async () => {
    const sent = [];
    const state = {
      admin: new ethers.Wallet(TEST_PRIVATE_KEY).address,
      nonce: 12,
      gasPrice: ethers.parseUnits("5", "gwei"),
      prices: { [Pairs.TOKENS.bsc.WBNB.toLowerCase()]: 600 },
    };

    const onBlock = createOnBlockHandler({
      pairs: [sampleBscPair],
      state,
      config: {
        network: "bsc",
        contractAddress: TEST_CONTRACT,
        dryRun: false,
        minProfitUsd: 0.6,
        gasPriceMultiplier: 1.2212,
        staticGasLimit: 400_000,
        blockDeadlineOffset: 2,
        maxExecutionWindowMs: 1500,
        heartbeatBlocks: 40,
      },
      transactionSender: {
        sendTransaction: async (tx) => {
          sent.push(tx);
          return [{ provider: "mock", hash: "0xdeadbeef", ok: true }];
        },
      },
      createContractFn: () => makeMockFlashswap(ethers.parseEther("0.05")),
    });

    const results = await onBlock({ number: 2000 }, {}, "fast-node");
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[0].value.status, "sent");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].nonce, 12);
    assert.equal(state.nonce, 13);
    assert.equal(sent[0].gasLimit, 400_000n);

    // Decode calldata to confirm exact Flashswap.start() arguments
    const decoded = iface.decodeFunctionData("start", sent[0].data);
    assert.equal(decoded[0], 2002n); // block 2000 + offset 2
    assert.equal(decoded[1].toLowerCase(), sampleBscPair.tokenBorrow.toLowerCase());
    assert.equal(decoded[2], ethers.parseEther(String(sampleBscPair.amountTokenPay)));
    assert.equal(decoded[3].toLowerCase(), sampleBscPair.tokenPay.toLowerCase());
  });

  it("aborts execution when elapsed time exceeds MAX_EXECUTION_WINDOW_MS", async () => {
    const res = await evaluatePair({
      pair: sampleBscPair,
      block: { number: 1000 },
      providerName: "slow-node",
      flashswap: makeMockFlashswap(ethers.parseEther("0.05"), 300_000n),
      state: {
        admin: new ethers.Wallet(TEST_PRIVATE_KEY).address,
        nonce: 0,
        gasPrice: ethers.parseUnits("5", "gwei"),
        prices: { [Pairs.TOKENS.bsc.WBNB.toLowerCase()]: 600 },
      },
      config: {
        contractAddress: TEST_CONTRACT,
        dryRun: false,
        minProfitUsd: 0.6,
        gasPriceMultiplier: 1.2212,
        staticGasLimit: 400_000,
        blockDeadlineOffset: 2,
        maxExecutionWindowMs: 1500,
      },
      transactionSender: { sendTransaction: async () => { throw new Error("should not send"); } },
      nativeTokenAddr: Pairs.TOKENS.bsc.WBNB.toLowerCase(),
      startMs: performance.now() - 2000, // already 2000ms elapsed
    });

    assert.equal(res.status, "out_of_window");
  });
});
