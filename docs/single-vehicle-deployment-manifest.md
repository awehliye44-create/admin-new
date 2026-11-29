# FINAL deployment manifest — Owner approval required

**Status:** Pre-deploy verification complete for transition gaps. **Do not deploy until Owner verifies Driver screens and explicitly approves.**  
**Date:** 2026-11-29  

| Artifact | Exact value |
|---|---|
| Admin branch | `single-vehicle-architecture` |
| Admin final deployment tip | *(stamped immediately after this commit lands on the branch tip)* |
| Admin prior green code tip | `14b4d7523b1d5c0f8e7983485fef30fe005b4077` |
| Included in tip | `legal_hold` column · operational superseded-row DELETE purge · cleanup/overwrite path protection · lock + dryrun |
| PR | https://github.com/awehliye44-create/admin-new/pull/150 |
| Driver tip (deploy target) | `5fd99b4f99c0d4cbe35b46dabdc40a18f4c111ac` |
| Driver production OTA **live** (all 4 runtimes) | `9f6049cd7e470079cccf2a6c9ebbe4ea4ae72632` — “Create Account email stays editable until verified (typo correction)” |
| Production DB migrations `202703071*` | **Not applied** (remote empty for `07100000` / `07110000` / `07120000`) |

**Unchanged freezes:** Financial freeze · Atomic STOP · Customer B2 @ 10% · Performance optimisation suspended · Driver Phase 2 open until production reliability verified  

---

## A. Screenshot evidence

| Screen | File | Auth | Notes |
|---|---|---|---|
| Admin Vehicles | `docs/single-vehicle-evidence/admin-vehicles-authenticated.png` | Super Admin SA002 on **production** Admin Pages | Fleet list authenticated. Still shows legacy **Set Active** (expected — PR #150 UI not on `main` yet). |
| Admin Driver Details → Documents (MK007 / BG70NOF) | `docs/single-vehicle-evidence/admin-driver-details-documents-mk007.png` | Same | Documents scoped to **Active vehicle · BG70NOF**; SA checklist. |
| Admin Driver Details → Vehicles | `docs/single-vehicle-evidence/admin-driver-details-vehicles-mk007.png` | Same | **Vehicles (1)** — BG70NOF Primary/Active. |
| Driver Sign-in landing | `docs/single-vehicle-evidence/driver-sign-in-landing.png` | App reachable | Prior landing capture. |
| Driver Sign In (Owner-ready) | `docs/single-vehicle-evidence/driver-sim-ready-for-owner.png` | **Unauthenticated — ready for Owner** | iPhone 17 Pro simulator + Metro (`941301`). **Welcome back** / Phone · Email · Send Code. Owner signs in directly — **no passwords/OTP requested in chat**. |
| Driver Vehicle | Pending Owner sign-in | Owner | Capture after Owner authenticates. |
| Driver My Documents | Pending Owner sign-in | Owner | Capture after Owner authenticates. |

**Simulator readiness:** Metro running (`APP_ENV=development`, Mapbox env present). App at Sign In. Owner verifies Vehicle + My Documents, then approves deployment.

---

## B. MK006 Android offer recovery regression

**Tip tested:** Driver `5fd99b4`  
**Automated suite (55/55 PASS):**

| Suite | Covers |
|---|---|
| `mk006OfferCardPresentationLock.test.ts` | Foreground push paints with `handoffRestore` when `onlineIntent===false` |
| `androidOfferAlertReliabilityLock.test.ts` | Android native alert ownership / reliability |
| `rideOfferForegroundOsGateLock.test.ts` | Foreground OS gate |
| `rideOfferRealtimeBindRaceLock.test.ts` | Realtime bind race / reconnect |
| `p0StaleOfferDiscardLock.test.ts` | Expired / withdrawn / assigned-elsewhere discard |
| `nearExpiryAcceptLock.test.ts` | Accept TTL SSOT |

**Not claimed:** Device-lab manual push on physical Android with tip `5fd99b4` — Owner may spot-check after OTA.

---

## C. Superseded documents — row purge + legal hold (verified in migrate)

Applies at migrate — not demote-only with orphaned files.

1. **Reconcile** demotes dual currents (`is_current=false`).  
2. **`documents.legal_hold boolean NOT NULL DEFAULT false`** — mark **before** migrate when compliance requires retention.  
3. **Operational purge (legally permitted):** for every `is_current=false AND legal_hold=false` document: enqueue `file_url` + attachment `storage_path` → **`DELETE` the documents row** (attachments **CASCADE**; inbox / `superseded_by` **SET NULL**).  
4. **Legal hold retained:** `legal_hold=true` rows are **not** deleted; their storage paths are protected by `document_storage_path_is_current_reference` (current **OR** legal_hold). Cleanup claim skips → `skipped_still_current_reference`.  
5. **Overwrite path:** in-place renew does **not** enqueue prior binaries when `v_doc.legal_hold=true`.  
6. **Eligibility:** only current docs on `resolve_current_vehicle_id` + SA checklist.

Lock: `documentInPlaceOverwriteLock.test.ts` (5/5 PASS locally via `./node_modules/.bin/vitest`).

---

## D. Abandoned-item monitoring & safe recovery

| Mechanism | Detail |
|---|---|
| Bound | `attempts` → `abandoned_at` at **10** |
| Never delete current / legal_hold | Claim RPC marks `skipped_still_current_reference` |
| Idempotent enqueue | Partial unique pending `(bucket_id, object_path)` |
| Consumer | pg_cron every 5 min → Edge `process-document-storage-cleanup` (Storage API) → `complete_document_storage_cleanup` |
| Monitor | `SELECT … FROM document_storage_cleanup_queue WHERE abandoned_at IS NOT NULL` |
| Safe recovery | Fix Storage/permissions; reset `abandoned_at`/`attempts` only after confirming path is not current/legal_hold |

---

## E. Installed Driver transition — FEATURE_REMOVED / DOCUMENT_CURRENT_EXISTS

**Verdict: legitimate renew + vehicle-change workflows are not broken.**

| Concern | Finding |
|---|---|
| Document renewal | Driver (production `9f6049c` **and** tip `5fd99b4`) writes **only** via `submitAuthenticatedDriverDocument` → RPC `submit_driver_document`. No client `documents.insert`. After migrate, RPC **UPDATE**s the current row (`in_place_overwrite`). |
| `DOCUMENT_CURRENT_EXISTS` | Raised **only** on raw **INSERT** of a second `is_current` row (trigger). Legitimate renew never hits it. |
| `FEATURE_REMOVED` | Stubs **Admin-only** multi-vehicle RPCs: `admin_set_trip_active_vehicle`, `admin_reactivate_driver_vehicle`, `admin_assign_shared_vehicle`, `admin_return_shared_vehicle_assignment`. Driver does not call these for renew. |
| Vehicle change | Driver uses `submit_driver_vehicle_change_request` → **`in_place_update`** (still live in `20270307110000`). |
| During cutover before Driver OTA | Installed `9f6049c` continues renew via same RPC name/signature. Multi-vehicle Admin UI paths return FEATURE_REMOVED (intentional). |
| After migrate | Prefer Driver OTA to `5fd99b4` in the same window (single-vehicle UI + MK006). Not required to unblock renew. |

---

## F. Required deployables

### F1. Database (production — Owner approve first)

1. Backup (§G)  
2. **If any docs must be retained:** `UPDATE documents SET legal_hold=true WHERE …` **before** migrate  
3. Apply in order:  
   - `20270307100000_single_vehicle_architecture.sql`  
   - `20270307110000_single_vehicle_inplace_update_and_invariants.sql`  
   - `20270307120000_document_inplace_overwrite_and_one_current_type.sql` (**includes legal_hold + operational DELETE purge**)  

### F2. Edge functions (deploy after migrate; `_shared` ships with each)

| Function | Why |
|---|---|
| **`process-document-storage-cleanup`** | Queue consumer (Storage API) |
| **`validate-driver`** | Eligibility via current-vehicle SSOT |
| **`accept-offer`** | Offer accept eligibility |
| **`auto-dispatch`** | Dispatch eligibility |
| **`scheduled-dispatch`** | Scheduled compliance |
| **`scheduled-ride-action`** | Same gate family |
| **`admin-scheduled-ride-action`** | Admin scheduled actions |
| **`send-driver-notification`** | Notify fan-out eligibility |
| **`restore-active-trip`** | Session restore / hydrate |
| **`guard-onboarding-login`** | Session-scoped auth revoke |
| **`bind-onecab-access-role`** | Session-scoped access role |
| **`guest-trip-status`** | Live trip hydrate |

Redeploy any other Edge that imports `_shared/driverDocumentEligibility.ts` / `rideOfferDriverEligibility.ts` / `driverEligibility.ts` in the same window.

### F3. Admin

- Merge PR #150 → `main` (GitHub Pages). Order: migrate → Edge → Admin main → Driver OTA.

### F4. Driver OTA coverage (coordinated release target)

Publish tip **`5fd99b4`** to **all four** production runtimes (same matrix as live `9f6049c`):

| Platform | Runtime version | Live group (pre-release) | Target tip |
|---|---|---|---|
| android | `1.0.6(64)` | `8f17a42f-53d5-4024-93b0-5059319a8f2d` (`9f6049c`) | `5fd99b4` |
| ios | `1.0.6(4)` | `2176aaa6-101d-4a34-9181-4d3e55695232` | `5fd99b4` |
| android | `1.0.7(66)` | `3b4aa54f-7de2-4b44-a1cf-2f2503878c92` | `5fd99b4` |
| ios | `1.0.7(16)` | `c123b6a7-5bae-407b-9c0b-9fc8a303c75e` | `5fd99b4` |

Includes: single-vehicle UI, MK006, auth lifecycle (`9ace19f`), blank-map recovery, create-account email (`9f6049c`).

---

## G. Backup, migration recovery, post-deploy verification

### Backup (before migrate)

1. Supabase physical backup / PITR confirmed.  
2. Logical export: `vehicles`, `documents`, `document_attachments`, `vehicle_change_requests`, `drivers` (id, code), `storage.objects` path listing for `driver-documents`.  
3. Row counts + MK007 / MK0015 spot queries.  
4. Optional: set `legal_hold=true` on any rows that must survive operational purge.

### Migration recovery

- Forward-only. Mid-file failure → PITR/restore; fix; re-run.  
- Edge lag after migrate: FEATURE_REMOVED + uniqueness protect fleet; cleanup cron idle until Edge up.

### Post-deploy gates (stop on failure)

1. `resolve_current_vehicle_id` MK007 → BG70NOF; archived docs not current.  
2. Dual-current count = 0; unique index present.  
3. Non-hold superseded **row count = 0**; legal_hold rows remain.  
4. Cleanup claim skips legal_hold / current paths.  
5. `submit_driver_document` in-place on a test driver (same `documents.id`).  
6. Go-online eligibility MK007 = BG70NOF-only docs.  
7. Offer accept / expire still atomic.  
8. Admin Vehicles: no Set Active / Assign after Pages deploy.  
9. Trips/payments smoke untouched.  
10. Driver OTA manifests for all four runtimes show `5fd99b4` message/commit.

---

## H. Coordinated release order (after Owner approval only)

Execute **with verification gates between stages**. Stop immediately if any mandatory gate fails.

1. Commit legal_hold/purge working-tree delta onto PR tip (if not already).  
2. Backup + optional `legal_hold` marks.  
3. **DB migrate** three files → gate §G.1–4.  
4. **Edge deploy** §F2 → gate cleanup claim + eligibility Edges healthy.  
5. **Admin** merge PR #150 → `main` → gate Vehicles UI.  
6. **Driver OTA** `5fd99b4` × 4 runtimes → gate §G.10.  
7. Post-deploy §G.5–9.

**Do not** change financial freeze, Atomic STOP, or Customer B2 @ 10%.

---

## I. Owner approval checklist

- [ ] Screenshots: Admin Vehicles + MK007 Documents/Vehicles reviewed  
- [ ] Driver Sign In simulator ready (Owner signs in; no credentials via chat)  
- [ ] Driver Vehicle + My Documents verified by Owner  
- [ ] MK006 lock suite results accepted  
- [ ] Operational row purge + legal_hold protection accepted  
- [ ] Installed-runtime renew safety (E) accepted  
- [ ] Exact SHAs / Edges / migrations / OTA matrix (header + F) accepted  
- [ ] Backup + recovery + staged gates accepted  
- [ ] **Approve production migrate + Edge + Admin main + Driver OTA**

**Until the boxes above are Owner-checked: no production DB push, no Edge deploy, no Admin main merge, no Driver OTA.**
