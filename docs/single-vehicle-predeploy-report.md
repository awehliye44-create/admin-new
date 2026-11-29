# Single-vehicle architecture — corrected pre-deploy report

**Status:** Corrections applied in repos. **NOT approved for production deploy.**

**Date:** 2026-11-29 (corrected after Owner review)

**Do not:** `supabase db push`, Edge deploy, Admin Pages (`main` push), Driver OTA.

**Preserved:** Financial freeze, Atomic STOP, Customer B2 @ 10%, performance suspension, Driver Phase 2 open.

---

## 0. Deploy gate

| Action | Status |
|---|---|
| Push `admin-new` `main` | **BLOCKED** — auto-deploys GitHub Pages |
| Push Admin review branch | Allowed |
| Push Driver `master` | Allowed (CI only; no OTA) |

---

## 1. Permanent removal (executable)

### Deleted files (Driver)

- `src/features/vehicleChange/data/savedVehiclesAdapter.ts`
- `src/features/vehicleChange/data/replacementDocumentsAdapter.ts`
- `src/features/documents/lib/resolveReplacementSessionHydration.ts`
- `src/features/documents/lib/replacementCaptureSession.ts` (+ `.test.ts`)
- `src/features/documents/lib/replacementCaptureDraft.ts` (+ `.test.ts`)
- `src/features/documents/lib/replacementDocumentUploadGate.ts` (+ `.test.ts`)

### Removed from product code

- All `forReplacement` / `replacementSides` / `parseForReplacementParam` route machinery from `DocumentDetailsScreen`, `LiveCameraScreen`, `resolveCameraCaptureMode`
- Hard-disabled `&& false` stubs removed (not left behind)
- Admin client wrappers deleted from `vehicleLifecycleAdmin.ts`:
  - `adminAssignSharedVehicle`
  - `adminReturnSharedVehicleAssignment`
  - `adminReactivateDriverVehicle`
  - `adminSetTripActiveVehicle`
  - `adminListOpenVehicleAssignments`
- Vehicles / Driver Details UI already stripped of Set Active / Assign / Return / Primary toggle

### Added

- `documentCaptureCompleteness.ts` — SSOT attachments only (same-vehicle renewal)
- Migration `20270307120000_document_inplace_overwrite_and_one_current_type.sql`
- MK006 lock + foreground present fix

### Repo-wide search (post-correction)

**Driver `src/` (product):** `forReplacement`, `savedVehiclesAdapter`, `replacementDocumentsAdapter` — **absent** from screens/adapters (locks assert deletion + absence).

**Admin `src/`:** `export async function adminAssignSharedVehicle` / `adminSetTripActiveVehicle` / `adminReactivateDriverVehicle` / `adminReturnSharedVehicleAssignment` — **absent**.

### Remaining compatibility (with retirement plan)

| Residual | Why | Retirement |
|---|---|---|
| DB columns `is_primary` / `is_trip_active` | Derived flags on the single current row; dropping columns needs dependency audit + separate migrate | After prod single-vehicle migrate + one release: drop UI/read reliance (done); column DROP migrate later |
| Historical migrations `20270305*` defining old RPCs | Must remain unchanged per Owner | Keep forever as history |
| Server RPC names still FEATURE_REMOVED stubs in `20270307110000` | Installed Admin until migrate | After migrate applied: optional DROP FUNCTION in follow-up |
| Generated `types.ts` still lists old RPC names | Regen after migrate | Regenerate post-deploy |
| `guest-trip-status` / restore hydrate `.order('is_primary')` | Display fallback with ≤1 current | Simplify to `resolve_current_vehicle_id` in follow-up Edge pass |
| `replacementExpiry.ts` name | Same-vehicle renewal expiry helper (not second vehicle) | Rename in cleanup PR |
| Unused StyleSheet keys in MyDocuments | Dead styles | Delete in cleanup PR |
| No indefinite client stubs for multi-vehicle | N/A — wrappers deleted | — |

---

## 2. In-place document overwrite

Migration `20270307120000_document_inplace_overwrite_and_one_current_type.sql`:

1. Upload validated (`storage.objects` must exist) **before** mutating row — else `STORAGE_OBJECT_MISSING` and existing document preserved  
2. `SELECT … FOR UPDATE` on current `(driver_id, document_type)`  
3. **UPDATE** same `documents` row: file_url, status→pending, expiry, clear rejection/review, stamp current vehicle for vehicle-scoped  
4. Side attachment **UPDATE**d in place (front/back remain parts of one logical document)  
5. Prior storage path enqueued on `document_storage_cleanup_queue`  
6. `process_document_storage_cleanup_batch` durable retry delete  

**Legal retention:** No statute-cited PHV retention period found in-repo. Product policy = **no operational accumulation**. Superseded binaries queued for delete after successful overwrite. If Admin requires a legal hold, export/hold outside this operational table before cleanup runs — do not retain indefinite operational history rows.

**Not a document history feature.**

---

## 3. Document uniqueness

- Drops separate vehicle / null-vehicle current indexes that allowed dual currents of the same type  
- Creates `uniq_documents_one_current_per_driver_type` on `(driver_id, document_type) WHERE is_current`  
- One-time reconcile keeps one keeper per type before index create  
- **Prod audit (live):** 0 dual-current rows; only MK0015 has null-vehicle-scoped currents (4 pending) — attach on vehicle reconcile  

Front/back = attachments under one `documents.id`.

---

## 4. Production reconciliation preparation

### Fleet

- Drivers with >1 non-archived vehicle: **0**  
- Dual current same type: **0**  
- Null vehicle-scoped currents: **MK0015 only (4)**

### MK007

| | |
|---|---|
| Authoritative vehicle | BG70NOF `d87216e6-…` |
| Archived docs | `is_current=false` on WZ17AB — **cannot** affect eligibility after current-vehicle SSOT |
| Before/after compliance | Before: eligibility historically polluted by multi-vehicle/hidden rules; After migrate+eligibility: current vehicle mandatory SA only. **Exact before/after decision requires migrate dry-run** — not executed (no db push). Plan: capture `get_driver_document_eligibility_internal` JSON before/after in staging |

### MK0015

| | |
|---|---|
| Vehicle | LT22KTU pending |
| Four docs | MOT/PHV/insurance/V5 pending, null vehicle_id, expiries unchanged |
| Plan | `null_doc_attached` to LT22KTU; no re-upload; no fabricated approvals |

### Other drivers

Equivalent null-vehicle-scoped defect: **only MK0015** in live audit.

---

## 5. MK006 correction

**Root cause:** Foreground push path logged `foreground_dropped_offline` and refused present when `onlineIntent` not yet restored after wake/stale socket — while native/OS could already alert → audible without card.

**Fix:** `presentForegroundRideOffer` always authoritatively fetches; presents with `handoffRestore: true` when `onlineIntent` is false; resumes pending offers on fetch miss. Does **not** extend TTL or bypass eligibility. Accept remains server-validated.

Lock: `mk006OfferCardPresentationLock.test.ts` (3 passed).

---

## 6. Verification

### Tests (local)

| Suite | Result |
|---|---|
| Admin locks (single-vehicle + inplace overwrite + assign removed) | 17 passed |
| Driver vehicle/doc + MK006 locks | 15 passed |

### CI / PR

- Driver push to `master` → full CI  
- Admin → open PR from `single-vehicle-architecture` (CI on PR; **no merge to main**)

### Screenshots

Simulator Mapbox env restored from approved `.env.qa` into `.env.local` (values not logged). Authenticated Admin/Driver screenshots: run after Metro with signed-in session; attach under `docs/single-vehicle-evidence/`. Prior RedBox was missing Mapbox token — fixed for local config.

---

## 7. Commits / deploy sequence

SHAs filled after commit/push.

**Safe sequence when Owner approves later:**

1. DB: `20270307100000` → `20270307110000` → `20270307120000`  
2. Verify reconcile report + eligibility samples (MK007/MK0015)  
3. Edge eligibility bundle  
4. Admin `main` (Pages) — explicit approval  
5. Driver OTA — explicit approval  

**Rollback:** prior Pages artifact; prior Edge; prior OTA; DB rollback SQL for new functions/indexes (prepare before prod apply).

---

## Owner architecture checklist

- ONE DRIVER / ONE VEHICLE / ONE CHECKLIST / ONE CURRENT DOC PER TYPE  
- IN-PLACE vehicle updates  
- IN-PLACE document overwrite  
- NO vehicle switching  
- NO unnecessary legacy client functionality  
- NO document accumulation  
