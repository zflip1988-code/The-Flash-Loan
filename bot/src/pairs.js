/**
 * Network-aware DEX routers, factories, tokens, decimals, and flash-swap pairs.
 * Modeled on Haehnchen/uniswap-arbitrage-flash-swap/src/pairs.js and extended
 * for both BSC and Polygon with proper per-token decimals.
 */

const DEXES = {
  bsc: {
    pancake: {
      router: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
      factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73",
      routerV1: "0x05fF2B0DB69458A0750badebc4f9e13aDd608C7F",
      factoryV1: "0xBCfCcbde45cE874adCB698cC183deBcF17952812",
    },
    panther: {
      router: "0xBe65b8f75B9F20f4C522e0067a3887FADa714800",
      factory: "0x670f55c6284c629c23baE99F585e3f17E8b9FC31",
    },
    apeswap: {
      router: "0xcF0feBd3f17CEf5b47b0cD257aCf6025c5BFf3b7",
      factory: "0x0841BD0B734E4F5853f0dD8d7Ea041c241fb0Da6",
    },
    biswap: {
      router: "0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8",
      factory: "0x858E3312ed3A876947EA49d572A7C42DE08af7EE",
    },
    jetswap: {
      router: "0xBe65b8f75B9F20f4C522e0067a3887FADa714800",
      factory: "0x0eb58E5c8aA63314ff5547289185cC4583DfCBD5",
    },
    mdex: {
      router: "0x7DAe51BD3E3376B8c7c4900E9107f12Be3AF1bA8",
      factory: "0x3CD1C46068dAEa5Ebb0d3f55F6915B10648062B8",
    },
  },
  polygon: {
    quickswap: {
      router: "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff",
      factory: "0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32",
    },
    sushiswap: {
      router: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506",
      factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4",
    },
    apeswap: {
      router: "0xC0788A3aD43d79aa53B09c2EaCc313A787d1d607",
      factory: "0xCf083Be4164828f00cAE704EC15a36D711491284",
    },
    dfyn: {
      router: "0xA102072A4C07F06EC3B4900FDC4C7B80b6c57429",
      factory: "0xE7Fb3e833eFE5F9c441105EB65Ef8b261266423B",
    },
  },
};

const TOKENS = {
  bsc: {
    WBNB: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
    BUSD: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56",
    USDT: "0x55d398326f99059fF775485246999027B3197955",
    USDC: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
    ETH: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8",
    BTCB: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c",
  },
  polygon: {
    WMATIC: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    USDC: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
    USDT: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
    DAI: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063",
    WETH: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
    WBTC: "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6",
  },
};

const NATIVE_WRAPPED = {
  bsc: TOKENS.bsc.WBNB,
  polygon: TOKENS.polygon.WMATIC,
};

const TOKEN_DECIMALS = {
  // Polygon non-18-decimal tokens
  [TOKENS.polygon.USDC.toLowerCase()]: 6,
  [TOKENS.polygon.USDT.toLowerCase()]: 6,
  [TOKENS.polygon.WBTC.toLowerCase()]: 8,
};

function getTokenDecimals(address) {
  if (!address) return 18;
  return TOKEN_DECIMALS[address.toLowerCase()] ?? 18;
}

function buildDirectionalPairs(label, tokenBorrow, tokenPay, amountTokenPay, dexA, dexB, nameA, nameB) {
  const tokenPayDecimals = getTokenDecimals(tokenPay);
  return [
    {
      name: `${label} ${nameA}>${nameB}`,
      tokenBorrow,
      amountTokenPay,
      tokenPay,
      tokenPayDecimals,
      sourceRouter: dexA.router,
      targetRouter: dexB.router,
      sourceFactory: dexA.factory,
    },
    {
      name: `${label} ${nameB}>${nameA}`,
      tokenBorrow,
      amountTokenPay,
      tokenPay,
      tokenPayDecimals,
      sourceRouter: dexB.router,
      targetRouter: dexA.router,
      sourceFactory: dexB.factory,
    },
  ];
}

function getDefaultPairs(network = "bsc") {
  const net = String(network || "bsc").toLowerCase();

  if (net === "polygon") {
    const { quickswap, sushiswap, apeswap } = DEXES.polygon;
    const { WMATIC, USDC, WETH, DAI } = TOKENS.polygon;

    return [
      ...buildDirectionalPairs("USDC/WMATIC", USDC, WMATIC, 5000, quickswap, sushiswap, "quickswap", "sushiswap"),
      ...buildDirectionalPairs("WMATIC/USDC", WMATIC, USDC, 2000, quickswap, sushiswap, "quickswap", "sushiswap"),
      ...buildDirectionalPairs("WETH/USDC", WETH, USDC, 5000, quickswap, sushiswap, "quickswap", "sushiswap"),
      ...buildDirectionalPairs("USDC/WMATIC", USDC, WMATIC, 5000, quickswap, apeswap, "quickswap", "apeswap"),
      ...buildDirectionalPairs("DAI/USDC", DAI, USDC, 5000, quickswap, sushiswap, "quickswap", "sushiswap"),
    ];
  }

  // Default: BSC pairs matching Haehnchen/uniswap-arbitrage-flash-swap
  const { pancake, panther, apeswap, biswap } = DEXES.bsc;
  const { WBNB, BUSD, USDT } = TOKENS.bsc;

  return [
    ...buildDirectionalPairs("BUSD/BNB", BUSD, WBNB, 10, pancake, panther, "pancake", "panther"),
    ...buildDirectionalPairs("BUSD/BNB", BUSD, WBNB, 10, pancake, apeswap, "pancake", "apeswap"),
    ...buildDirectionalPairs("BUSD/BNB", BUSD, WBNB, 10, pancake, biswap, "pancake", "biswap"),
    ...buildDirectionalPairs("USDT/BNB", USDT, WBNB, 10, pancake, biswap, "pancake", "biswap"),
  ];
}

/**
 * Returns the active trading pairs for the selected network.
 * Supports optional custom JSON override via PAIRS_JSON env var.
 */
function getPairs(network = "bsc", customPairsJson = "") {
  if (customPairsJson && customPairsJson.trim() !== "") {
    const parsed = JSON.parse(customPairsJson);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("PAIRS_JSON must be a non-empty JSON array");
    }
    return parsed.map((p, idx) => {
      for (const field of ["name", "tokenBorrow", "amountTokenPay", "tokenPay", "sourceRouter", "targetRouter", "sourceFactory"]) {
        if (p[field] === undefined || p[field] === null || p[field] === "") {
          throw new Error(`PAIRS_JSON[${idx}] missing required field "${field}"`);
        }
      }
      return {
        ...p,
        tokenPayDecimals: p.tokenPayDecimals ?? getTokenDecimals(p.tokenPay),
      };
    });
  }

  return getDefaultPairs(network);
}

module.exports = {
  DEXES,
  TOKENS,
  NATIVE_WRAPPED,
  TOKEN_DECIMALS,
  getTokenDecimals,
  getPairs,
};
