#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
name=wa-relay-check-$$
network="$name-network"
# Local only: isolated network, no published ports or hosted credentials.
trap 'docker rm -f "$name-db" "$name-rest" >/dev/null 2>&1 || :; docker network rm "$network" >/dev/null 2>&1 || :' EXIT
docker network create --internal "$network" >/dev/null
docker run -d --rm --name "$name-db" --network "$network" --network-alias db -e POSTGRES_DB=wa_dev -e POSTGRES_PASSWORD=local-check-only postgres:16-alpine >/dev/null
for i in $(seq 1 50); do docker exec "$name-db" pg_isready -h 127.0.0.1 -U postgres -d wa_dev >/dev/null 2>&1 && break; sleep .2; done
cat docker/init.sql supabase/migrations/*.sql | docker exec -i "$name-db" psql -X -q -U postgres -d wa_dev -v ON_ERROR_STOP=1 --single-transaction -f -
docker run -d --rm --name "$name-rest" --network "$network" --network-alias rest \
  -e PGRST_DB_URI=postgres://authenticator:local-dev-only@db:5432/wa_dev -e PGRST_DB_SCHEMAS=public \
  -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET=relay-local-test-signing-key-not-for-deployment postgrest/postgrest:v14.5 >/dev/null
docker run --rm --network "$network" -v "$PWD:/app:ro" -w /app -e RELAY_DB_CONTRACT_TEST=1 oven/bun:1.5.0 bun test test/relay-db-contract.test.ts
