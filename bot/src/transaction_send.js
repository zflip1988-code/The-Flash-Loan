const { ethers } = require("ethers");
const { createProvider, getProviderName } = require("./block_subscriber");

/**
 * Creates a multi-provider transaction fanout sender modeled on
 * Haehnchen/uniswap-arbitrage-flash-swap/src/transaction_send.js.
 *
 * Signs the transaction ONCE locally with the fixed nonce and broadcasts
 * the raw signed transaction concurrently across every configured provider
 * ("first node wins, executed at most once via nonce").
 *
 * @param {string[]} endpoints   RPC / WSS / IPC URLs
 * @param {string}   privateKey  Signer private key
 * @param {Object}   [options]   { already, createProviderFn, chainId }
 */
function factory(endpoints = [], privateKey = "", options = {}) {
  const {
    already = [],
    createProviderFn = createProvider,
    chainId = null,
  } = options;

  const instances = [];

  for (const existing of already) {
    instances.push({ provider: existing, name: "fixed", owned: false });
  }

  for (const endpoint of endpoints) {
    const provider = createProviderFn(endpoint);
    instances.push({ provider, name: getProviderName(endpoint), owned: true });
  }

  const wallet = privateKey ? new ethers.Wallet(privateKey) : null;
  let cachedChainId = chainId;

  async function resolveChainId() {
    if (cachedChainId !== null && cachedChainId !== undefined) {
      return cachedChainId;
    }
    for (const inst of instances) {
      try {
        const net = await inst.provider.getNetwork();
        cachedChainId = net.chainId;
        return cachedChainId;
      } catch (_) {
        // try next provider
      }
    }
    throw new Error("Unable to resolve chainId from any configured provider");
  }

  return {
    get address() {
      return wallet ? wallet.address : null;
    },

    /**
     * Signs txData once and broadcasts to all providers concurrently.
     * Returns an array of per-provider results.
     */
    sendTransaction: async (txData) => {
      if (!wallet) {
        throw new Error("TransactionSender has no wallet configured (missing PRIVATE_KEY)");
      }
      if (instances.length === 0) {
        throw new Error("TransactionSender has no providers configured");
      }

      const resolvedChainId = txData.chainId ?? (await resolveChainId());
      const unsignedTx = {
        to: txData.to,
        data: txData.data,
        gasLimit: BigInt(txData.gasLimit ?? txData.gas),
        gasPrice: BigInt(txData.gasPrice),
        nonce: Number(txData.nonce),
        chainId: BigInt(resolvedChainId),
        type: 0, // Legacy gasPrice tx matching BSC & Polygon flash-swap conventions
      };

      const signedTx = await wallet.signTransaction(unsignedTx);

      const results = await Promise.allSettled(
        instances.map(async (inst) => {
          try {
            const response = await inst.provider.broadcastTransaction(signedTx);
            console.log(
              `[${new Date().toLocaleString()}] [${inst.name}]: Transaction hash: ${response.hash}`
            );
            return { provider: inst.name, hash: response.hash, ok: true };
          } catch (err) {
            const message = err?.shortMessage || err?.message || String(err);
            // Expected when a faster provider already propagated the same nonce/tx
            const benign =
              message.toLowerCase().includes("already known") ||
              message.toLowerCase().includes("nonce too low");
            const logFn = benign ? console.log : console.error;
            logFn(`[${new Date().toLocaleString()}] [${inst.name}]:`, JSON.stringify(message));
            return { provider: inst.name, error: message, benign, ok: false };
          }
        })
      );

      return results.map((r) => (r.status === "fulfilled" ? r.value : { ok: false, error: String(r.reason) }));
    },

    keepAlive: async () => {
      await Promise.allSettled(
        instances.map(async (inst) => {
          await inst.provider.getBlockNumber();
        })
      );
    },

    close: async () => {
      await Promise.allSettled(
        instances
          .filter((inst) => inst.owned && typeof inst.provider.destroy === "function")
          .map((inst) => Promise.resolve(inst.provider.destroy()))
      );
    },
  };
}

module.exports = {
  factory,
};
