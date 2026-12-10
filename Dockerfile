# The deployed app: one Node process that serves the web page, the API and the shared rooms.
# Fly builds this image on its own builders during `fly deploy`.

ARG NODE_VERSION=26
ARG PNPM_VERSION=12.6.0

# ---- build: install everything, build the web app ----
FROM node:${NODE_VERSION}-slim AS build
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
# Manifests first, so a code change doesn't redo the install. .pnpmfile.cjs is part of the lockfile's
# checksum: without it the frozen install fails.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY apps/web apps/web
# No VITE_WS_URL: the built page talks to the server at its own address (sync/serverUrl.ts).
RUN pnpm --filter @sketch/web build
# Keys stay on the server (CLAUDE.md rule 1): the same check CI runs, since Fly's builds don't go
# through CI.
RUN ! grep -rElI 'sk-ant-|sk-(proj|svcacct|admin)-|lsv2_|(ANTHROPIC|IMAGE|OPENAI|LANGSMITH)_API_KEY|TURNSTILE_SECRET_KEY' apps/web/dist

# ---- runtime: the server's production dependencies, its source and the built page ----
FROM node:${NODE_VERSION}-slim
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
# Every workspace manifest, so the frozen install matches the whole lockfile; only the server's
# production dependencies are installed.
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile --prod --filter @sketch/server
COPY tsconfig.base.json ./
COPY apps/server/tsconfig.json apps/server/
COPY apps/server/src apps/server/src
COPY --from=build /app/apps/web/dist apps/web/dist
COPY docker-start.sh /usr/local/bin/docker-start.sh

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data
EXPOSE 8080
WORKDIR /app/apps/server
# Starts as root only to hand the volume to the unprivileged `node` user, then runs as `node`.
CMD ["/usr/local/bin/docker-start.sh"]
