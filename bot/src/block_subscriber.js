const { ethers } = require("ethers");
const { performance } = require("perf_hooks");

/**
 * Extracts a clean display name for a provider endpoint URL or IPC socket path.
 */
function getProviderName(endpoint) {
  if (endpoint.endsWith(".ipc")) return "ipc";
  try {
    return new URL(endpoint).hostname;
  } catch (_) {
    return endpoint;
  }
}

/**
 * Creates an ethers v6 provider for wss://, ws://, .ipc, or http(s):// endpoints.
 */
function createProvider(endpoint) {
  if (endpoint.endsWith(".ipc")) {
    return new ethers.IpcSocketProvider(endpoint);
  }
  if (endpoint.startsWith("ws://") || endpoint.startsWith("wss://")) {
    return new ethers.WebSocketProvider(endpoint);
  }
  return new ethers.JsonRpcProvider(endpoint);
}

/**
 * Creates a block deduplicator implementing Haehnchen's "first-win + recovery window" rule:
 * - First provider to report block N triggers immediately.
 * - Another provider reporting the same block N within `recoveryWindowMs` (default 500ms)
 *   is also allowed through as a recovery path.
 * - Older blocks or late duplicates are ignored.
 */
function createBlockDeduplicator(recoveryWindowMs = 500, nowFn = () => performance.now()) {
  let lastBlock = 0;
  let lastBlockTime = 0;

  return function shouldProcess(blockNumber) {
    const now = nowFn();
    if (blockNumber <= lastBlock) {
      if (blockNumber === lastBlock && now - lastBlockTime < recoveryWindowMs) {
        return true;
      }
      return false;
    }

    lastBlock = blockNumber;
    lastBlockTime = now;
    return true;
  };
}

/**
 * Subscribes to new block headers across multiple WSS, IPC, or HTTP providers.
 *
 * @param {string[]} endpoints   List of wss://, .ipc, or https:// RPC URLs
 * @param {Function} callback    Called with (blockObj, provider, providerName)
 * @param {Object}   [options]   { recoveryWindowMs, pollIntervalMs, reconnectDelayMs, createProviderFn }
 * @returns {{ close: () => Promise<void> }}
 */
function subscribe(endpoints, callback, options = {}) {
  const {
    recoveryWindowMs = 500,
    pollIntervalMs = 1500,
    reconnectDelayMs = 10_000,
    createProviderFn = createProvider,
  } = options;

  const shouldProcess = createBlockDeduplicator(recoveryWindowMs);
  const cleanups = [];
  let closed = false;

  for (const endpoint of endpoints) {
    const providerName = getProviderName(endpoint);
    const isHttp = endpoint.startsWith("http://") || endpoint.startsWith("https://");

    if (isHttp) {
      const provider = createProviderFn(endpoint);
      let timer = null;
      let polling = false;

      console.log(`[${providerName}] Connected via HTTP polling (${pollIntervalMs} ms)`);

      const poll = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          const blockNumber = await provider.getBlockNumber();
          if (shouldProcess(blockNumber)) {
            callback({ number: blockNumber }, provider, providerName);
          }
        } catch (err) {
          console.error(`[${providerName}] HTTP poll error:`, err.message || err);
        } finally {
          polling = false;
        }
      };

      poll();
      timer = setInterval(poll, pollIntervalMs);

      cleanups.push(async () => {
        if (timer) clearInterval(timer);
        if (typeof provider.destroy === "function") {
          await Promise.resolve(provider.destroy()).catch(() => {});
        }
      });
      continue;
    }

    // WebSocket or IPC subscription with automatic reconnect
    let activeProvider = null;
    let reconnectTimer = null;

    const connect = () => {
      if (closed) return;

      const provider = createProviderFn(endpoint);
      activeProvider = provider;

      console.log(`[${providerName}] Subscribing to new blocks...`);

      provider.on("block", (blockNumber) => {
        if (closed) return;
        if (shouldProcess(blockNumber)) {
          callback({ number: blockNumber }, provider, providerName);
        }
      });

      provider.on("error", (err) => {
        console.error(`[${providerName}] Provider error:`, err?.message || err);
      });

      // Attach underlying WebSocket close/error hooks when available for auto-reconnect
      const ws = provider.websocket;
      if (ws && typeof ws.on === "function") {
        ws.on("open", () => {
          console.log(`[${providerName}] WebSocket connected`);
        });
        ws.on("close", (code) => {
          if (closed) return;
          console.error(`[${providerName}] WebSocket closed (code ${code}), reconnecting in ${reconnectDelayMs} ms`);
          scheduleReconnect();
        });
        ws.on("error", (err) => {
          console.error(`[${providerName}] WebSocket error:`, err?.message || err);
        });
      }
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer) return;
      const prev = activeProvider;
      activeProvider = null;
      if (prev && typeof prev.destroy === "function") {
        Promise.resolve(prev.destroy()).catch(() => {});
      }
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, reconnectDelayMs);
    };

    connect();

    cleanups.push(async () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (activeProvider && typeof activeProvider.destroy === "function") {
        await Promise.resolve(activeProvider.destroy()).catch(() => {});
      }
    });
  }

  return {
    close: async () => {
      closed = true;
      await Promise.allSettled(cleanups.map((fn) => fn()));
    },
  };
}

module.exports = {
  subscribe,
  createProvider,
  getProviderName,
  createBlockDeduplicator,
};
