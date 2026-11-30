# syntax=docker/dockerfile:1.7

FROM node:24-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10 --activate
WORKDIR /app

FROM base AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/contracts/package.json ./packages/contracts/
COPY web-console/package.json ./web-console/
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
RUN pnpm run build

FROM node:24-slim AS runtime
ENV NODE_ENV=production
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app

RUN groupadd -r anthys && useradd -r -g anthys -d /app -s /sbin/nologin anthys \
  && mkdir -p /app/.state /app/.workspace \
  && chown -R anthys:anthys /app

COPY --from=build --chown=anthys:anthys /app/package.json /app/pnpm-workspace.yaml /app/drizzle.config.ts ./
COPY --from=build --chown=anthys:anthys /app/node_modules ./node_modules
COPY --from=build --chown=anthys:anthys /app/packages/contracts ./packages/contracts
COPY --from=build --chown=anthys:anthys /app/dist ./dist
COPY --from=build --chown=anthys:anthys /app/web-console/dist ./web-console/dist
COPY --from=build --chown=anthys:anthys /app/drizzle ./drizzle
COPY --from=build --chown=anthys:anthys /app/src/db ./src/db
COPY --from=build --chown=anthys:anthys /app/src/types ./src/types
COPY --from=build --chown=anthys:anthys /app/config ./config
COPY --from=build --chown=anthys:anthys /app/skills ./skills
COPY --from=build --chown=anthys:anthys /app/plugins ./plugins
COPY --from=build --chown=anthys:anthys /app/deploy/card-templates ./deploy/card-templates

USER anthys
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.ADMIN_PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
