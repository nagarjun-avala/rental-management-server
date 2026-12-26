# syntax=docker/dockerfile:1
# HomeLedger API. Build: docker build -t homeledger-server .
# Run:   docker run --env-file .env -p 4000:4000 homeledger-server
# On start it syncs the schema the same way as the Render start command (pre-push SQL, prisma db push,
# safeguards) and then starts the API. Set SKIP_DB_SYNC=1 to start the API only.
# The worker uses the same image: docker run --env-file .env homeledger-server node dist/worker.js

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS base
# openssl: Prisma's schema engine (prisma db push) needs it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g npm@11 --no-audit --no-fund
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
# prisma generate reads prisma7.config.ts, which needs a DATABASE_URL even though nothing connects at build time.
ARG DATABASE_URL=postgresql://build:build@localhost:5432/build

# ---- build: all dependencies, compile TypeScript to dist/ ----
FROM base AS build
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN DATABASE_URL=$DATABASE_URL npm run build

# ---- prod-deps: runtime dependencies only (prisma CLI comes along as a peer of @prisma/client) ----
FROM base AS prod-deps
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma7.config.ts ./
# Scripts run here: @prisma/engines downloads the schema engine that prisma db push uses, and postinstall
# runs prisma generate (the generated client is replaced by the one from the build stage anyway).
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund

# ---- runtime ----
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    PORT=4000 \
    NPM_CONFIG_UPDATE_NOTIFIER=false
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json prisma7.config.ts ./
COPY --chown=node:node prisma ./prisma
# STORAGE_DRIVER=local (development only) writes here; mount a volume to keep uploads.
RUN mkdir -p /app/.uploads && chown node:node /app/.uploads
COPY --chown=node:node docker/entrypoint.sh /usr/local/bin/homeledger-entrypoint
RUN chmod +x /usr/local/bin/homeledger-entrypoint
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# The entrypoint execs node, so node is PID 1 and gets SIGTERM directly (server.ts shuts down cleanly).
ENTRYPOINT ["homeledger-entrypoint"]
CMD ["node", "dist/server.js"]
