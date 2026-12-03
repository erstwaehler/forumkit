FROM oven/bun:1.4.4 AS build
WORKDIR /workspace
COPY . .
RUN bun install --frozen-lockfile
RUN bun run --cwd apps/web build

FROM build AS development
ENV APP_ENV=development HOME=/tmp HOST=0.0.0.0 PORT=3000
RUN chown -R 10001:10001 /workspace/apps/web
USER 10001:10001
EXPOSE 3000
CMD ["bun", "run", "--cwd", "apps/web", "dev", "--host", "0.0.0.0", "--port", "3000"]

FROM oven/bun:1.4.4 AS runtime
WORKDIR /workspace
ENV APP_ENV=production HOME=/tmp HOST=0.0.0.0 PORT=3000
COPY package.json bun.lock bunfig.toml ./
COPY apps/web/package.json ./apps/web/package.json
COPY packages/config/package.json ./packages/config/package.json
COPY packages/proto/package.json ./packages/proto/package.json
COPY packages/sdk/package.json ./packages/sdk/package.json
COPY packages/ui/package.json ./packages/ui/package.json
RUN bun install --frozen-lockfile --production --filter '@forumkit/web...'
COPY --from=build --chown=10001:10001 /workspace/apps/web/server.ts ./apps/web/server.ts
COPY --from=build --chown=10001:10001 /workspace/apps/web/dist ./apps/web/dist
USER 10001:10001
EXPOSE 3000
CMD ["bun", "run", "--cwd", "apps/web", "start"]
