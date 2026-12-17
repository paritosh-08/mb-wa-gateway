FROM node:22-bookworm-slim AS app
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && mkdir /data && chown node:node /data
COPY src ./src
USER node
CMD ["node", "src/server.js"]

FROM app AS local-fixture
COPY docker/local-api.js ./docker/local-api.js
CMD ["node", "docker/local-api.js"]

FROM app AS recorder
