# Build context is the repo root (npm workspaces share one lockfile): see compose.yaml.
# Base images are pinned by digest (T-46): a tag moves, a digest does not, so two builds of one commit start from the same bytes.
# The digest is the multi-arch index's (docker buildx imagetools inspect <tag>), so amd64 CI and an arm64 Mac both resolve it.
# Dependabot (docker ecosystem) keeps the `tag@sha256` form current. Never paste a per-platform digest here.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci -w @qb/web
COPY tsconfig.base.json ./
COPY apps/web apps/web
# Shows the Demo accounts panel on the login page; it fills in the email and the demo password (so the password is in the bundle).
# Off unless asked for (T-43): a build that nobody configured must not carry a demo credential. compose.yaml says the same.
ARG VITE_SHOW_DEMO_ACCOUNTS=false
ENV VITE_SHOW_DEMO_ACCOUNTS=$VITE_SHOW_DEMO_ACCOUNTS
RUN npm run build -w @qb/web

# Unprivileged nginx: runs as a non-root user and listens on 8080.
FROM nginxinc/nginx-unprivileged:1.31-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e
# The base image's Alpine packages age between its releases. The image scan (T-43) found a CRITICAL (brotli-libs) with a fix that the
# base tag did not have yet; `apk upgrade` takes the fixes at build time. Root for this one line only, then back to the unprivileged user.
USER root
RUN apk upgrade --no-cache
USER 101
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/web/security-headers.inc /etc/nginx/conf.d/security-headers.inc
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
# The image says for itself whether it is serving (T-46), so `docker run` and any orchestrator see it; compose inherits this.
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.revision=$GIT_SHA
