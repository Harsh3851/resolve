# syntax=docker/dockerfile:1.7
# Build context: repository root.  docker build -f apps/api/Dockerfile .
# Debian slim (glibc), not Alpine: onnxruntime-node (transformers.js) needs glibc. It is a
# dependency for dev/test local embeddings only; production never loads it (see npm ci below).
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json tsconfig.node.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
RUN npm ci -w @resolve/shared -w @resolve/api --include-workspace-root --ignore-scripts
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npm run build -w @resolve/shared && npm run build -w @resolve/api

FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
# --ignore-scripts: no install-time code from dependencies. Nothing here needs an install script:
# onnxruntime-node's postinstall is skipped on purpose, as production never loads local embeddings
# (EMBEDDINGS_PROVIDER must be workers-ai, rejected at boot otherwise; ADR-0016), so the
# in-process model never runs in this image. Workspace symlinks are replaced by real copies below.
# npm nests a dependency under apps/api/node_modules when another workspace needs a different
# version of it at the root (htmlparser2 12 for the API, 10 for the web build), so the runtime
# stage copies that folder too; mkdir keeps the COPY valid when nothing is nested.
RUN npm ci -w @resolve/shared -w @resolve/api --omit=dev --ignore-scripts \
  && rm -rf node_modules/@resolve \
  && mkdir -p apps/api/node_modules

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=prod-deps --chown=node:node /repo/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build --chown=node:node /repo/packages/shared/package.json ./node_modules/@resolve/shared/package.json
COPY --from=build --chown=node:node /repo/packages/shared/dist ./node_modules/@resolve/shared/dist
COPY --from=build --chown=node:node /repo/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=node:node /repo/apps/api/dist ./apps/api/dist
USER node
WORKDIR /app/apps/api
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Render free = 512 MB: cap the V8 heap at 400 MB so RSS stays under the limit (ADR-0016).
ENV NODE_OPTIONS="--max-old-space-size=400"
CMD ["node", "--enable-source-maps", "--max-old-space-size=400", "dist/main.js"]
