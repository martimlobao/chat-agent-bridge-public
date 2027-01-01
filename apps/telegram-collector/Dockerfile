# syntax=docker/dockerfile:1
# Build with the repo root as context: docker build -f apps/telegram-collector/Dockerfile .

# Bun installs the workspace and bundles the collector (inlining the workspace packages'
# TypeScript); Node runs it, like the WhatsApp collector.
FROM oven/bun:1.3.14 AS build
WORKDIR /repo
COPY . .
RUN bun install --frozen-lockfile --production --filter @bridge/telegram-collector
RUN cd apps/telegram-collector && bun run build

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
# Bun's isolated linker: the root store plus the collector's symlinks into it.
COPY --from=build /repo/node_modules node_modules
COPY --from=build /repo/apps/telegram-collector/node_modules apps/telegram-collector/node_modules
COPY --from=build /repo/apps/telegram-collector/package.json apps/telegram-collector/package.json
COPY --from=build /repo/apps/telegram-collector/dist apps/telegram-collector/dist
RUN mkdir /data && chown node:node /data
USER node
ENV DATA_DIR=/data PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/telegram-collector/dist/main.js"]
