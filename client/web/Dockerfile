# syntax=docker/dockerfile:1
# The image of the web client, from the root of the repository:
#   docker build -f client/web/Dockerfile .
FROM node:24.24.0-slim AS build
WORKDIR /app
# The manifests of every workspace, which npm ci checks against the lockfile, then the dependencies of the client alone. The root
# runs no script, since its prepare installs the Git hooks
COPY --parents package.json package-lock.json client/*/package.json packages/*/package.json services/*/package.json ./
RUN npm pkg delete scripts.prepare && npm ci --workspace client/web
COPY tsconfig.base.json ./
COPY packages/crdt/src packages/crdt/src
COPY client/web client/web
RUN npm run build --workspace client/web

# Only the static files of the build, served by nginx as a user other than root on port 8080
FROM nginxinc/nginx-unprivileged:1.31.7-alpine-slim
COPY client/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/client/web/dist /usr/share/nginx/html
