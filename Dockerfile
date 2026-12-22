# ─────────────────────────────────────────────────────────────────────────────
# Stage 1: Install bot production dependencies
# ─────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /app/bot

COPY bot/package*.json ./
RUN npm install --omit=dev --ignore-scripts

# ─────────────────────────────────────────────────────────────────────────────
# Stage 2: Runtime
# ─────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine AS runtime

# Non-root user for security
RUN addgroup -S botuser && adduser -S botuser -G botuser

WORKDIR /app

# Copy bot source, ABI, and production dependencies
COPY --from=builder /app/bot/node_modules ./bot/node_modules
COPY bot/package.json                     ./bot/package.json
COPY bot/watcher.js                       ./bot/watcher.js
COPY bot/src                              ./bot/src
COPY bot/abis                             ./bot/abis

# Logs directory (writable by botuser)
RUN mkdir -p /app/logs && chown botuser:botuser /app/logs

USER botuser

# Health check — confirm node process is alive every 60s
HEALTHCHECK --interval=60s --timeout=10s --start-period=15s --retries=3 \
  CMD pgrep -x node > /dev/null || exit 1

WORKDIR /app/bot

CMD ["node", "watcher.js"]
