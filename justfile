local_compose := "docker compose --file compose.yaml"
hosted_project := "mb-wa-gateway-hosted"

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
    {{local_compose}} up --build --wait

# Stop the local stack without removing volumes.
down:
    {{local_compose}} down

# Permanently delete the local database, private media, and saved link after confirmation.
down-purge:
    #!/bin/sh
    set -eu
    config=$({{local_compose}} config --no-interpolate)
    project=$(printf '%s\n' "$config" | sed -n 's/^name: //p')
    case "$project" in
        '' | '{{hosted_project}}' | *[!a-z0-9_-]*)
            printf '%s\n' 'Cannot purge: no safe local Compose project selected.' >&2
            exit 1
            ;;
    esac
    if [ ! -t 0 ]; then
        printf '%s\n' 'Cannot purge without an interactive terminal.' >&2
        exit 1
    fi
    printf 'Permanently delete the local database, private media, and saved WhatsApp link for %s? Type purge to confirm: ' "$project"
    if ! IFS= read -r confirm || [ "$confirm" != purge ]; then
        printf '%s\n' 'Purge cancelled. Nothing was deleted.'
        exit 0
    fi
    {{local_compose}} --project-name "$project" down --volumes

# Start the recorder with Supabase configured in .env; does not link WhatsApp.
up-hosted:
    docker compose -p {{hosted_project}} -f compose.recorder.yaml up --build --wait

# Stop the standalone recorder without removing its session volume.
down-hosted:
    docker compose -p {{hosted_project}} -f compose.recorder.yaml down

# Apply the gateway schema to the configured Supabase database once.
migrate-hosted:
    docker compose run --rm migrate
