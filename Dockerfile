# One image for app, worker and migrations (worker/migrate run TypeScript via tsx).
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NEXT_TELEMETRY_DISABLED=1 \
    COREPACK_HOME=/opt/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
# Fetch the pnpm version from package.json at build time, so containers need no network to start.
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && corepack install && chmod -R a+rX /opt/corepack

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && rm -rf node_modules .next/cache

# Runtime dependencies only (tsx runs start, worker and migrate; typescript reads next.config.ts).
FROM base AS prod-deps
RUN pnpm install --prod --frozen-lockfile

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app /app
COPY --from=prod-deps /app/node_modules ./node_modules
# The only places the processes write to: Next.js cache and the data folder (crawler archives, caches).
RUN mkdir -p .next/cache data && chown -R node:node .next/cache data
USER node
EXPOSE 3000
CMD ["pnpm", "start"]
