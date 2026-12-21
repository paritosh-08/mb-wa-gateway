FROM oven/bun:1.5.0 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY docker/local-api.ts ./docker/local-api.ts
COPY prototype/relay.ts ./prototype/relay.ts
COPY scripts ./scripts
RUN bun run typecheck && bun run build

FROM oven/bun:1.5.0 AS app
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production && mkdir /data && chown bun:bun /data
COPY src ./src
COPY --from=build /app/dist ./dist
# Keep the existing named volumes writable across upgrades and rollbacks.
USER 1000:1000
CMD ["bun", "src/server.ts"]

FROM app AS local-fixture
COPY docker/local-api.ts ./docker/local-api.ts
CMD ["bun", "docker/local-api.ts"]

FROM app AS recorder
ENV SERVE_ADMIN_UI=1

# Deployment entrypoint: same gateway routes, no browser UI.
FROM app AS gateway-api
ENV BIND_HOST=0.0.0.0 WA_AUTH_DIR=/data/wa-auth
