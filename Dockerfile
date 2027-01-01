# syntax=docker/dockerfile:1

# Bun installs the workspace and bundles the collector (inlining @bridge/shared's TypeScript);
# Node runs it, because Baileys is only trusted on Node.
FROM oven/bun:1.3.14 AS build
WORKDIR /repo
COPY . .
RUN bun install --frozen-lockfile --production --filter @bridge/whatsapp-collector
RUN cd apps/whatsapp-collector && bun run build

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
# Bun's isolated linker: the root store plus the collector's symlinks into it.
COPY --from=build /repo/node_modules node_modules
COPY --from=build /repo/apps/whatsapp-collector/node_modules apps/whatsapp-collector/node_modules
COPY --from=build /repo/apps/whatsapp-collector/package.json apps/whatsapp-collector/package.json
COPY --from=build /repo/apps/whatsapp-collector/dist apps/whatsapp-collector/dist
RUN mkdir /data && chown node:node /data
USER node
ENV DATA_DIR=/data PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/whatsapp-collector/dist/main.js"]
