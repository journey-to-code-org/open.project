# open.project: one image that serves the API, webhooks, the live feed, the Discord bot and the built web app.
# Railway builds it from the repository root (docs/deploy-railway.md); it runs anywhere Docker does.
#
#   docker build -t open-project .
#   docker run --env-file .env -p 3000:3000 open-project
#
# Migrations are not run by the server. On Railway the pre-deploy command runs them (`npm run db:migrate`); elsewhere,
# run that command against the database before starting a new version.

ARG NODE_VERSION=22

# ---- dependencies: only the manifests, so the install is cached until a package.json changes ----
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/automation/package.json packages/automation/
COPY packages/chat/package.json packages/chat/
COPY packages/core/package.json packages/core/
COPY packages/discord/package.json packages/discord/
COPY packages/store/package.json packages/store/
COPY packages/sync/package.json packages/sync/
COPY packages/tracker/package.json packages/tracker/
RUN npm ci --no-audit --no-fund

# ---- build: the web app's static files ----
FROM deps AS build
COPY . .
RUN npm run build

# ---- runtime ----
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
# The server runs its TypeScript through tsx, so the installed tree (tsx included) comes along. The web app ships
# only as its built files; its source is not needed at runtime.
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json tsconfig.json ./
COPY --chown=node:node apps/server ./apps/server
COPY --chown=node:node packages ./packages
COPY --from=build --chown=node:node /app/apps/web/package.json ./apps/web/package.json
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# The server runs as PID 1 directly (not under npm), so SIGTERM reaches its handler and it shuts down cleanly.
CMD ["node", "--import", "tsx", "apps/server/src/main.ts"]
