# Build context is the repo root (npm workspaces share one lockfile): see compose.yaml.
FROM node:22-bookworm-slim AS build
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
FROM nginxinc/nginx-unprivileged:1.29-alpine
# The base image's Alpine packages age between its releases. The image scan (T-43) found a CRITICAL (brotli-libs) with a fix that the
# base tag did not have yet; `apk upgrade` takes the fixes at build time. Root for this one line only, then back to the unprivileged user.
USER root
RUN apk upgrade --no-cache
USER 101
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/web/security-headers.inc /etc/nginx/conf.d/security-headers.inc
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
