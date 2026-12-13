#!/usr/bin/env bash
# Two-connection burst test for passenger_map_nearby_rate_allow. Never production.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
PG_BIN="${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
PORT="${PRIVACY_NEARBY_PG_PORT:-55434}"
DATA="$(mktemp -d /tmp/onecab-privacy-rate-XXXXXX)"

cleanup() {
  "$PG_BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$DATA"
}
trap cleanup EXIT

"$PG_BIN/initdb" -D "$DATA" -U postgres -A trust >/dev/null
"$PG_BIN/pg_ctl" -D "$DATA" -o "-p $PORT -k $DATA -c listen_addresses='' -c max_connections=20" -l "$DATA/server.log" -w start >/dev/null

psqlq() {
  "$PG_BIN/psql" -h "$DATA" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -qAt "$@"
}

psqlq -c "
CREATE UNLOGGED TABLE public.passenger_map_nearby_rate (
  user_id uuid PRIMARY KEY,
  window_10s_start timestamptz NOT NULL,
  hits_10s integer NOT NULL,
  window_60s_start timestamptz NOT NULL,
  hits_60s integer NOT NULL
);
"

psqlq <<'SQL'
CREATE FUNCTION public.passenger_map_nearby_rate_allow(p_user_id uuid)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_row public.passenger_map_nearby_rate%ROWTYPE;
  v_hits10 integer;
  v_hits60 integer;
  v_start10 timestamptz;
  v_start60 timestamptz;
  v_inserted uuid;
BEGIN
  IF p_user_id IS NULL THEN RETURN true; END IF;
  INSERT INTO public.passenger_map_nearby_rate VALUES (p_user_id, v_now, 1, v_now, 1)
  ON CONFLICT (user_id) DO NOTHING
  RETURNING user_id INTO v_inserted;
  IF v_inserted IS NOT NULL THEN RETURN true; END IF;
  SELECT * INTO v_row FROM public.passenger_map_nearby_rate WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_start10 := v_row.window_10s_start; v_hits10 := v_row.hits_10s;
  IF v_now - v_row.window_10s_start > interval '10 seconds' THEN v_start10 := v_now; v_hits10 := 0; END IF;
  v_start60 := v_row.window_60s_start; v_hits60 := v_row.hits_60s;
  IF v_now - v_row.window_60s_start > interval '60 seconds' THEN v_start60 := v_now; v_hits60 := 0; END IF;
  IF v_hits10 >= 8 OR v_hits60 >= 16 THEN RETURN false; END IF;
  UPDATE public.passenger_map_nearby_rate
     SET window_10s_start = v_start10, hits_10s = v_hits10 + 1,
         window_60s_start = v_start60, hits_60s = v_hits60 + 1
   WHERE user_id = p_user_id;
  RETURN true;
END;
$$;
SQL

U='11111111-1111-4111-8111-111111111111'
SQLW="SELECT count(*) FILTER (WHERE public.passenger_map_nearby_rate_allow('${U}'::uuid)) FROM generate_series(1, 20);"

out1="$(mktemp)"
out2="$(mktemp)"
psqlq -c "$SQLW" >"$out1" &
p1=$!
psqlq -c "$SQLW" >"$out2" &
p2=$!
wait "$p1"
wait "$p2"

a="$(tr -d '[:space:]' <"$out1")"
b="$(tr -d '[:space:]' <"$out2")"
hits="$(psqlq -c "SELECT hits_10s FROM public.passenger_map_nearby_rate WHERE user_id = '${U}';")"
sum=$((a + b))
echo "concurrent_allowed_a=$a concurrent_allowed_b=$b sum=$sum hits_10s=$hits"
if [[ "$sum" -gt 8 ]]; then
  echo "FAIL: concurrent connections bypassed 8/10s (sum=$sum)" >&2
  exit 1
fi
if [[ "$hits" -gt 8 ]]; then
  echo "FAIL: stored hits_10s=$hits exceeds burst" >&2
  exit 1
fi
echo "PASS concurrent rate limiter sum=$sum hits_10s=$hits"
