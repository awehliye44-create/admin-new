#!/usr/bin/env bash
# Disposable PostGIS (Docker) for 9-arg privacy RPC. Never production.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${PRIVACY_POSTGIS_NAME:-onecab-postgis-privacy}"
PORT="${PRIVACY_POSTGIS_PORT:-55435}"
IMAGE="${PRIVACY_POSTGIS_IMAGE:-postgis/postgis:16-3.4}"
PLATFORM="${PRIVACY_POSTGIS_PLATFORM:-linux/amd64}"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --platform "$PLATFORM" \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -p "127.0.0.1:${PORT}:5432" \
  "$IMAGE" >/dev/null

echo "Waiting for PostGIS on :${PORT}..."
for _ in $(seq 1 60); do
  if docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "$NAME" pg_isready -U postgres >/dev/null

# Apply fixture from host via psql if available, else docker exec.
SQL="$REPO/supabase/tests/passenger_map_nearby_privacy_postgis_isolated.sql"
MIG="$REPO/supabase/migrations/20261213200000_passenger_map_nearby_privacy.sql"
# Inline the migration where the fixture says \i — copy both into the container.
docker cp "$MIG" "$NAME":/tmp/privacy_mig.sql
# Rewrite \i to the container path
TMP="$(mktemp)"
sed 's|\\i supabase/migrations/20261213200000_passenger_map_nearby_privacy.sql|\\i /tmp/privacy_mig.sql|' \
  "$SQL" >"$TMP"
docker cp "$TMP" "$NAME":/tmp/privacy_fixture.sql
rm -f "$TMP"

docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -f /tmp/privacy_fixture.sql
