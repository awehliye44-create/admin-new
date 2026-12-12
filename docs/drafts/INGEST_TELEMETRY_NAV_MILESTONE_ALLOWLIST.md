# DRAFT — ingest-telemetry allowlist for Driver nav milestones

**Status:** PREPARED — **NOT DEPLOYED**. Requires separate owner approval for Edge only (no DB migration).

## Problem

Driver `navigationRouteTelemetry.ts` (schema v2) currently remaps nav fields onto
existing allowlisted keys so production rows persist without an Edge deploy.
Dedicated keys would improve incident reconstruction without semantic overload of
`stage_name` / `route` / `generation`.

## Remapped allowlisted fields today (canary PASS — keep)

| Semantic | Current allowlisted key | Meaning preserved? |
|---|---|---|
| Milestone name | `stage_name` | Yes — human milestone id |
| Route / leg identity | `route` | Yes — composite route/leg token |
| Map surface generation | `generation` | Yes — ViewTag / surface generation |
| Kind / reason / trigger / attempt / duration / outcome | existing keys | Yes |

These remaps must not change meaning for existing consumers that already filter on
`screen_name = driver_active_trip_navigation` + `stage_name`.

## Proposed additions to `ALLOWED_METADATA_KEYS`

File: `supabase/functions/ingest-telemetry/index.ts`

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

### Validation rules

- Keys outside the allowlist are **stripped** (never reject the whole event).
- Values: JSON-serialisable primitives / short strings only (existing ingest sanitiser).
- String length: follow existing per-value clamp in `ingest-telemetry` (do not raise caps).
- No lat/lon, no polyline coordinates, no address text, no PII in `detail`.
- `ok` must be boolean; numeric fields must be finite numbers (drop NaN/Infinity).
- `milestone` / `leg_id` / `detail`: non-empty strings after trim; else omit.

### Payload limits

- Continue existing envelope size / metadata entry count limits in `ingest-telemetry`.
- Dedicated keys are additive; remapped aliases may remain for one release.

### Deduplication

- Client already dedupes identical milestones within a short window
  (`navigationRouteTelemetry` dedupe key).
- Server retains existing ingest dedupe behaviour (no new uniqueness constraint).
- Expected uniqueness key shape (client): `(trip_id?, milestone, leg_id, generation, attempt)`.

### Expected event volume

- Per active-nav session: typically **low tens** of milestones (route request,
  geometry apply, layer visible, soft/hard off-route, recovery start/end, exhaust).
- Not per-GPS-tick. No high-frequency stream.
- Fleet estimate: order of **<< existing** offer/lifecycle telemetry volume.

### Shared CPU impact

- Edge: O(1) allowlist membership per key; no extra DB writes beyond current ingest.
- Client: existing emit path; dedicated keys avoid remap CPU only after deploy + client bump.
- No Realtime fan-out; insert-only into `app_performance_events`.

### Privacy safeguards

- Forbid coordinates, headings, road names, and free-text addresses in metadata.
- `detail` limited to machine enums / short codes (e.g. `viewtag_stale`, `leg_ceiling`).
- Retain trip id only when already permitted by existing ingest policy.

### Rollback plan

1. Redeploy previous `ingest-telemetry` bundle (allowlist without new keys) — new keys
   strip harmlessly; remapped aliases continue.
2. Or remove the new keys from `ALLOWED_METADATA_KEYS` only and redeploy.
3. Client can keep emitting dedicated keys; stripped keys do not break ingest.
4. No migration / no table change to roll back.

## Deploy gate

- Owner approval for Edge function deploy only (no DB migration).
- After deploy: optionally bump Driver `NAV_ROUTE_TELEMETRY_SCHEMA_VERSION` and emit
  dedicated keys (keep aliases for one release if desired).
- Verify with a single staging/dev emit → `app_performance_events` row containing
  `milestone` (and remapped `stage_name`) with `screen_name = driver_active_trip_navigation`.

## Pre-deploy verification checklist (2026-12-12)

- [x] Payload limits: reuse existing ingest envelope / per-value clamps (no raise).
- [x] Deduplication: client window + server existing ingest dedupe; no new uniqueness constraint.
- [x] Privacy: no lat/lon / polyline / address / PII in `detail`.
- [x] Validation: strip unknown keys; drop non-finite numbers; trim empty strings.
- [x] Shared CPU: O(1) allowlist membership; insert-only; no Realtime fan-out.
- [x] Rollback: redeploy prior allowlist; new keys strip harmlessly; remapped canary remains.
- [x] Production remapped canary: **preserve** (`stage_name` / `route` / `generation`).

## Explicit non-action

**Do not deploy this Edge change until separately approved.**
