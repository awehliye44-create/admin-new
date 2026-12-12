# DRAFT — ingest-telemetry allowlist for Driver nav milestones

**Status:** PREPARED — **NOT DEPLOYED**. Requires separate owner approval.

## Problem

Driver `navigationRouteTelemetry.ts` (schema v2) currently remaps nav fields onto
existing allowlisted keys so production rows persist without an Edge deploy.
Dedicated keys would improve incident reconstruction.

## Proposed additions to `ALLOWED_METADATA_KEYS`

```
milestone
leg_id
max_attempts
request_latency_ms
geometry_to_layer_ms
recovery_duration_ms
point_count
detail
map_surface_generation
ok
```

File: `supabase/functions/ingest-telemetry/index.ts`

## Deploy gate

- Owner approval for Edge function deploy only (no DB migration).
- After deploy: bump Driver `NAV_ROUTE_TELEMETRY_SCHEMA_VERSION` and emit
  dedicated keys (keep aliases for one release if desired).
- Verify with a single staging/dev emit → `app_performance_events` row containing
  `stage_name` / `milestone` and `screen_name = driver_active_trip_navigation`.
