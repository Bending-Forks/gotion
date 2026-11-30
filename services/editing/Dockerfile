# syntax=docker/dockerfile:1
# The image of Editing, from the root of the repository:
#   docker build -f services/editing/Dockerfile .
# The official Node.js image, since the Kafka client is a native binding; Node.js runs the TypeScript sources with type stripping, as in development
FROM node:24.22.3-slim
ENV NODE_ENV=production
WORKDIR /app
# The manifests of every workspace, which npm ci checks against the lockfile, then the dependencies of Editing alone. The root
# runs no script, since its prepare installs the Git hooks
COPY --parents package.json package-lock.json client/*/package.json packages/*/package.json services/*/package.json ./
RUN npm pkg delete scripts.prepare \
 && npm ci --omit=dev --workspace services/editing \
 && npm cache clean --force
COPY packages/crdt/src packages/crdt/src
COPY services/editing/src services/editing/src
COPY services/editing/migrations services/editing/migrations
USER node
EXPOSE 8080
CMD ["node", "services/editing/src/main.ts"]
