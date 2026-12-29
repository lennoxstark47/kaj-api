# The Kaj server: the API, Claude's address (/mcp) and the kaj commands. See deploy/DEPLOY.md.
# Docker Hub's official image, from Google's copy of it: the server can't reach Docker Hub itself
# (KDEV-90). Same image, same digest.
FROM mirror.gcr.io/library/node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM mirror.gcr.io/library/node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# For attachments that are kept on this server. A new volume takes over who owns it.
RUN mkdir -p /var/lib/kaj/files && chown node:node /var/lib/kaj/files
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/server.js"]
