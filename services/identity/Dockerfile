FROM oven/bun:1.4.4 AS build
WORKDIR /workspace
COPY . .
RUN bun install --frozen-lockfile
RUN bun run --filter @forumkit/identity build

FROM oven/bun:1.4.4 AS runtime
WORKDIR /workspace
ENV APP_ENV=production HOME=/tmp
COPY --from=build --chown=10001:10001 /workspace/services/identity/dist ./dist
USER 10001:10001
EXPOSE 3001
CMD ["bun", "dist/server.js"]
