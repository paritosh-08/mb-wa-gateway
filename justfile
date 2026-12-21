default:
    @just --list

# Install the pinned dependencies for local development.
setup:
    bun install --frozen-lockfile

# Type-check the gateway, admin UI, and local fixture.
typecheck:
    bun run typecheck

# Run the gateway's synthetic tests without credentials.
test:
    bun run test

# Check types and run the tests.
check: typecheck test

# Start the local recorder, PostgreSQL, and storage fixture.
up:
    docker compose up --build --wait

# Stop the local stack without removing volumes.
down:
    docker compose down

# Start the recorder with Supabase configured in .env; does not link WhatsApp.
up-hosted:
    docker compose -p mb-wa-gateway-hosted -f compose.recorder.yaml up --build --wait

# Stop the standalone recorder without removing its session volume.
down-hosted:
    docker compose -p mb-wa-gateway-hosted -f compose.recorder.yaml down

# Apply the gateway schema to the configured Supabase database once.
migrate-hosted:
    docker compose run --rm migrate
