# Build context is the repo root (npm workspaces share one lockfile): see compose.yaml.
# Base images are pinned by digest (T-46): a tag moves, a digest does not, so two builds of one commit start from the same bytes.
# The digest is the multi-arch index's (docker buildx imagetools inspect <tag>), so amd64 CI and an arm64 Mac both resolve it.
# Dependabot (docker ecosystem) keeps the `tag@sha256` form current. Never paste a per-platform digest here.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci -w @qb/api
COPY tsconfig.base.json ./
COPY apps/api apps/api
# prisma.config.ts reads DATABASE_URL even for `generate`; any syntactically valid value works here.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npm run build -w @qb/api

# One-shot job (compose service `migrate`): migrations, optional demo seed, first admin. It has the Prisma
# CLI and the dev dependencies and never serves traffic; the runtime image below has neither.
FROM build AS migrate
ENV NODE_ENV=production
# Prisma's schema engine needs libssl, which the slim image lacks.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
# Nothing here runs npm (the script calls the Prisma binary and node), and npm's own bundled packages (tar, cross-spawn, ...) are what
# the image scan (T-43) flagged in the node base image. A package manager that is not in the image cannot be exploited in it.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
# The Prisma CLI writes into its own engines folder on first use.
RUN chown -R node:node /app/node_modules/@prisma /app/node_modules/prisma
WORKDIR /app/apps/api
USER node
# Which commit this image came from (T-46). Last, so a new commit does not invalidate any layer above it.
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.revision=$GIT_SHA
ENTRYPOINT ["./docker-migrate.sh"]

FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS runtime
ENV NODE_ENV=production
# The client library may still look for libssl.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
# Production dependencies only: no test or build tooling. npm still installs the Prisma CLI as a peer of
# @prisma/client, so delete it: migrations run in the `migrate` job and the API never needs it.
RUN npm ci -w @qb/api --omit=dev && npm cache clean --force \
 && rm -rf node_modules/prisma node_modules/.bin/prisma \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
# (npm itself goes too, last: the API is started with node, and npm's bundled packages were the CRITICAL finding of the image scan.)
COPY --from=build /app/apps/api/dist apps/api/dist
RUN chown -R node:node /app
USER node
WORKDIR /app/apps/api
EXPOSE 4000
# No HEALTHCHECK here on purpose: the `worker` service runs this same image with no HTTP server and would be unhealthy forever.
# The API's check is in compose.yaml, where it belongs to the service.
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.revision=$GIT_SHA
ENTRYPOINT ["node", "dist/server.js"]
