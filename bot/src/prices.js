const { TOKENS, NATIVE_WRAPPED } = require("./pairs");

const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=binancecoin,matic-network,polygon-ecosystem-token,ethereum,bitcoin,tether,usd-coin,binance-usd,dai&vs_currencies=usd";

const FALLBACK_PRICES = {
  // BSC
  [TOKENS.bsc.WBNB.toLowerCase()]: 600,
  [TOKENS.bsc.BUSD.toLowerCase()]: 1,
  [TOKENS.bsc.USDT.toLowerCase()]: 1,
  [TOKENS.bsc.USDC.toLowerCase()]: 1,
  [TOKENS.bsc.ETH.toLowerCase()]: 3000,
  [TOKENS.bsc.BTCB.toLowerCase()]: 90000,
  // Polygon
  [TOKENS.polygon.WMATIC.toLowerCase()]: 0.5,
  [TOKENS.polygon.USDC.toLowerCase()]: 1,
  [TOKENS.polygon.USDT.toLowerCase()]: 1,
  [TOKENS.polygon.DAI.toLowerCase()]: 1,
  [TOKENS.polygon.WETH.toLowerCase()]: 3000,
  [TOKENS.polygon.WBTC.toLowerCase()]: 90000,
};

let lastGoodPrices = {};

/**
 * Fetches live USD token prices from CoinGecko for both BSC and Polygon tokens.
 * Falls back gracefully to last known prices or conservative defaults if rate-limited.
 */
async function getPrices(fetchImpl = globalThis.fetch) {
  const prices = {};

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let response;
    try {
      response = await fetchImpl(COINGECKO_URL, {
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response || !response.ok) {
      throw new Error(`CoinGecko HTTP ${response ? response.status : "no response"}`);
    }

    const json = await response.json();

    const bnb = json?.binancecoin?.usd;
    const matic = json?.["polygon-ecosystem-token"]?.usd ?? json?.["matic-network"]?.usd;
    const eth = json?.ethereum?.usd;
    const btc = json?.bitcoin?.usd;
    const usdt = json?.tether?.usd ?? 1;
    const usdc = json?.["usd-coin"]?.usd ?? 1;
    const busd = json?.["binance-usd"]?.usd ?? 1;
    const dai = json?.dai?.usd ?? 1;

    // BSC token addresses
    if (bnb) prices[TOKENS.bsc.WBNB.toLowerCase()] = bnb;
    if (busd) prices[TOKENS.bsc.BUSD.toLowerCase()] = busd;
    if (usdt) prices[TOKENS.bsc.USDT.toLowerCase()] = usdt;
    if (usdc) prices[TOKENS.bsc.USDC.toLowerCase()] = usdc;
    if (eth) prices[TOKENS.bsc.ETH.toLowerCase()] = eth;
    if (btc) prices[TOKENS.bsc.BTCB.toLowerCase()] = btc;

    // Polygon token addresses
    if (matic) prices[TOKENS.polygon.WMATIC.toLowerCase()] = matic;
    if (usdc) prices[TOKENS.polygon.USDC.toLowerCase()] = usdc;
    if (usdt) prices[TOKENS.polygon.USDT.toLowerCase()] = usdt;
    if (dai) prices[TOKENS.polygon.DAI.toLowerCase()] = dai;
    if (eth) prices[TOKENS.polygon.WETH.toLowerCase()] = eth;
    if (btc) prices[TOKENS.polygon.WBTC.toLowerCase()] = btc;

    if (Object.keys(prices).length > 0) {
      lastGoodPrices = { ...lastGoodPrices, ...prices };
    }

    return prices;
  } catch (err) {
    console.error("[prices] CoinGecko fetch failed, using cached/fallback prices:", err.message || err);
    return Object.keys(lastGoodPrices).length > 0
      ? { ...lastGoodPrices }
      : { ...FALLBACK_PRICES };
  }
}

function getNativeTokenAddress(network = "bsc") {
  const net = String(network || "bsc").toLowerCase();
  return (NATIVE_WRAPPED[net] || NATIVE_WRAPPED.bsc).toLowerCase();
}

module.exports = {
  getPrices,
  getNativeTokenAddress,
  FALLBACK_PRICES,
};
