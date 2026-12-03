FROM node:22-bookworm-slim
WORKDIR /app
# Install a few lightweight packages used by some sqlite3 builds and for health checks
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini sqlite3 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
# Install production dependencies (including sqlite3 native bindings compatible with debian base)
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .
VOLUME ["/app/data"]
EXPOSE 4000
# Use tini as init to reap processes; start the app
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "index.js"]
