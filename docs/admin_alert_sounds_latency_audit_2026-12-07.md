# Admin "Alert Sounds" latency alerts — audit (2026-12-07)

Alerts: `api_latency_admin_panel_alert-sounds` and `admin_panel_slow:alert-sounds`, first detected 14:00:04 UTC
("Avg 4341 ms, P95 15 764 ms over 5 calls"; metadata later `count 7, p95 14 083`). Both are produced by
`ops_detect_admin_panel_issues` from `app_performance_events` (`app_name = admin_panel`, `screen_name = alert-sounds`,
`metric_name = api_latency`), which the Admin web client records through the global fetch interceptor
(`src/lib/telemetry/fetchInterceptor.ts`) for every Supabase call made **while the browser is on `/alert-sounds`**.

## 1. Individual samples (production `app_performance_events`, 11:00–14:40 UTC)

| UTC | metric | ms | note |
|---|---|---|---|
| 11:13:22 – 11:19:29 | api_latency ×4 | 327 – 455 | normal |
| 12:28:05 | api_latency | **2 264** | single sample → raised the 12:30 alert pair ("over 1 events") |
| 13:51:47 – 13:56:31 | api_latency ×4 | 436 – 874 | normal |
| **13:59:49** | api_latency | **19 486** | the outlier behind the 14:00 alerts |
| 14:01:29 | interaction_delay `FETCH_FAILED` | 30 | fetch threw (network error) |
| 14:01:29 | api_latency ×2 | 355, 371 | normal |
| 14:37:48 – 14:38:58 | api_latency ×3 | 489 – 1 476 | normal / mild |

All 16 rows have `metadata = {}` — the request path is not recorded (see §4).

## 2. Backend timing for the same operations (Cloudflare gateway `edge_logs`, `response.origin_time`)

| Path | 13:50–14:02 | whole day (00:00–15:00) |
|---|---|---|
| `GET /rest/v1/alert_sounds` | 28 – 45 ms | 44 req, avg 27, **max 230 ms**, 0 errors |
| `GET /rest/v1/alert_sound_mappings` | 23 – 104 ms | 124 req, avg 43, **max 281 ms**, 0 errors |
| `GET /storage/v1/object/public/alert-sounds/*.wav` | – | 16 req, avg 51, max 396 ms, 0 errors |
| Admin RPCs on the same screen (`admin_page_select`, `admin_sidebar_badge_counts`) 13:59:29–30 | 33 – 51 ms | – |

Postgres: 0 statement timeouts, 0 new deadlocks 12:00–15:10 UTC; database connections 18; lock waits 0.

## 3. Where the 19.5 s went

- The sample was flushed to `ingest-telemetry` at **13:59:49.420**; its fetch therefore ended ≤ 13:59:49 and started ≈ 13:59:30.
- The Admin browser's last gateway requests before that were at **13:59:29.9–30.1** (three RPCs, 33–51 ms at origin). Between
  13:59:30.1 and **14:00:08.5** the gateway logged **no request at all** from the Admin browser.
- At 14:00:26 the browser re-ran the full sign-in bootstrap (`user_roles`, `staff_profiles`, `role_page_permissions`,
  `staff_service_areas`) — a page reload; at 14:01:11 the browser's Cloudflare colo changed **MAN → LHR**; at 14:01:29 a
  fetch failed outright (`FETCH_FAILED`, 30 ms).
- Conclusion: the 19.5 s was spent **client-side / on the network path** (a request that never completed at the gateway, then
  a reload and a changed network route), not in Supabase. No database, auth, storage or Edge component was slow.
- The request/refetch pattern on the screen is normal: one `alert_sounds` + one `alert_sound_mappings` per mount, a refetch
  after each mutation; no loop (max 3 pairs/minute, all at focus/mount boundaries).

## 4. Confirmed defects

| # | Defect | Scope | Correction |
|---|---|---|---|
| D1 | Fetch interceptor sends the request path as metadata key `operation`; `ingest-telemetry` keeps only allow-listed keys (`endpoint`, `method`, …) and silently drops `operation`, so every `api_latency` row is unattributable (`{}`). | Admin observability only | `trackApiLatency` / `startApiTimer` now emit `endpoint` (already allow-listed). Lock test `src/lib/telemetry/core.test.ts`. Admin web only — no Edge publication, no financial path. |
| D2 (observation, not corrected) | `ops_detect_admin_panel_issues` raises a **critical** alert from a single sample (12:28 "over 1 events", one 2 264 ms call). | Alert noise | Recommendation only: require ≥ 3 samples in the window before `critical`. Not changed (no speculative tuning). |

## 5. Customer heads-up audible alert — correlation

- Customer and Driver devices never call the Admin screen; they read the same `alert_sound_mappings` / `alert_sounds` tables
  (`fetchAlertSoundManifest.ts`) and the public storage objects. Day-long maxima 281 ms / 396 ms, 0 errors — manifest
  delivery to devices was never degraded.
- All 11 mappings are active with an existing storage object (`obj = 1`), including `customer / campaign_heads_up`
  (mapping updated 06:41 UTC today after the Customer OTA `bde0689`, 06:02 UTC, which made every Customer heads-up
  Admin-authoritative).
- The previously reported silent Customer heads-up (CU051: `expo_notifications_fallback_notification_channel`,
  `trigger: null` + `sound: false`) was a **client presentation** defect fixed in that OTA, unrelated to Admin latency.
- Determination: the 14:00 alerts affect **Admin configuration UX only** (one operator browser, one stalled request).
  They do not affect Customer/Driver notification delivery. No shared root cause. One heads-up per authoritative lifecycle
  event is unchanged; no notification or financial workflow was touched.
