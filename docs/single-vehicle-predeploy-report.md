# Single-vehicle architecture — pre-deploy report

**Status:** Implementation complete in repos. **Not applied to production DB / Edge / Admin Pages / Driver OTA.**

**Date:** 2026-11-29  
**Owner gate:** Do not `supabase db push`, deploy Edge, publish Driver OTA, or deploy Admin until this report is reviewed.

**Freeze preservation:** Financial freeze, Atomic STOP, Customer B2 @ 10% untouched. Performance optimisation remains suspended. Driver Phase 2 + seven-day acceptance remain open.

---

## 0. Deployment gate (push decision)

| Repo | Branch | On push | Decision |
|---|---|---|---|
| `admin-new` | `main` | **YES — auto-deploys Admin to GitHub Pages** (`Deploy Admin Panel` → `adminonecab.net`) | **DO NOT push `main`** until deploy approved |
| `admin-new` | non-`main` branch | CI only (PR); Pages deploy is `push: branches: [main]` only | Safe for code review push |
| `onecab-driver-native` | `master` | CI regression + Android manifest merge only — **no EAS build/OTA** | Safe to push |

Workflow evidence:
- `admin-new/.github/workflows/deploy-github-pages.yml` — `on.push.branches: [main]` → build + `actions/deploy-pages`
- `onecab-driver-native/.github/workflows/ci.yml` — jest locks + local Gradle manifest; no `eas update` / store submit

---

## 1. Permanent removal

### 1.1 What was removed from operational use (not soft-hide)

**Admin UI (rewritten / stripped)**
- `src/pages/Vehicles.tsx` — removed Set Active, Assign shared dialog, Return to fleet card/actions, Add Vehicle CTA, Primary-choice badge, open shared-assignment table
- `src/components/drivers/DriverDetailsDialog.tsx` — removed Set Active / Reactivate / Return / shared-assignment fetch; checklist binds `activeVehicle = currentVehicle ?? null` (no trip-active-only null)
- `src/components/vehicles/AdminVehicleEditDialog.tsx` — removed **Primary vehicle** switch; edit no longer patches `is_primary`

**Driver UI (rewritten)**
- `VehicleChangeScreen.tsx` / `VehicleChangeRequestFormScreen.tsx` — “Update vehicle” in-place approval path; no saved-vehicle switch list in product copy
- `CollapsibleVehicleSection.tsx` — Update vehicle entry only
- `MyDocumentsScreen.tsx` — no “Send replacement vehicle documents” / `forReplacement=1` routes in UI

**Backend / DB (migrations ready, not applied)**
- `20270307100000_single_vehicle_architecture.sql` — `resolve_current_vehicle_id`, reconcile report, SSOT + eligibility retarget to current vehicle
- `20270307110000_single_vehicle_inplace_update_and_invariants.sql` — in-place VCR (`change_kind=in_place_update`), one-current unique index + insert guard, active-trip edit lock, **FEATURE_REMOVED** stubs for:
  - `admin_set_trip_active_vehicle`
  - `admin_reactivate_driver_vehicle`
  - `admin_assign_shared_vehicle`
  - `admin_return_shared_vehicle_assignment`

**Edge**
- `supabase/functions/_shared/driverDocumentEligibility.ts` — ranks vehicle docs with `currentVehicleId` from `resolve_current_vehicle_id`

**Locks rewritten (not softened)**
- Admin: `singleVehicleArchitectureLock.test.ts` (new), `vehicleAdminManagementControlsLock.test.ts`, `vehicleAssignDriverPickerLock.test.ts`
- Driver: `vehicleChangeFlowLock.test.ts`, `replacementUploadFlowLock.test.ts`

### 1.2 Exact files deleted

**None.** Removal is by rewriting operational paths + FEATURE_REMOVED RPC bodies. Historical migration SQL files that originally *created* multi-vehicle RPCs are retained for audit (correct — do not rewrite history).

Legacy adapter files still present but **not operationally reachable from UI** (see §1.4).

### 1.3 Repository-wide search — operational multi-vehicle impossible in product UI

Commands (admin-new `src/`):

```
rg -n "Set Active|Return to fleet|Assign shared|Assign to driver|Primary vehicle|adminAssignSharedVehicle|adminSetTripActiveVehicle|adminReactivateDriverVehicle" src
```

**Product UI hits after strip:** only comments + lock tests asserting absence + `vehicleLifecycleAdmin.ts` client wrappers (see residual).

Commands (driver `src/`):

```
rg -n "Manage saved vehicles|Send replacement vehicle|forReplacement=1" src
```

**Product UI:** no My Documents / Profile hits for those strings. Remaining hits are lock tests, capture-session helpers with `forReplacement && false` hard-close in LiveCamera/DocumentDetails, and `resolveCameraCaptureMode` URL builder (unreachable while UI never passes `forReplacement=1`).

Lock proof (local):
- Admin vitest: **14 passed** (`singleVehicleArchitectureLock` + `vehicleAdminManagementControlsLock` + `vehicleAssignDriverPickerLock`)
- Driver jest: **13 passed** (`vehicleChangeFlowLock` + `replacementUploadFlowLock`)

### 1.4 Remaining legacy references (justified)

| Reference | Why it remains | Operational? |
|---|---|---|
| `vehicleLifecycleAdmin.ts` `adminAssignSharedVehicle` / `adminSetTripActiveVehicle` / `adminReactivateDriverVehicle` / return wrappers | Typed client still maps RPC names; after migrate returns `FEATURE_REMOVED`; **no Admin UI calls** | No (UI stripped; post-migrate RPC stub) |
| Generated `src/integrations/supabase/types.ts` RPC typings | Regenerated from schema; names exist until types refresh after migrate | Types only |
| Column `vehicles.is_primary` / `is_trip_active` | Kept as derived flags on the single current row (migrate sets both true on current) | Not a switch UI |
| `selectDriverDetailsVehicle` may prefer `is_primary` | Selection among ≤1 non-archived row after invariant | Harmless |
| `guest-trip-status` / `restore-active-trip` / `hydrateLiveTripAssignmentIdentity` `.order('is_primary')` | Identity hydrate fallback when picking a vehicle row for display | With ≤1 current, no multi-pick |
| Payment provider `is_primary` | Unrelated Revolut/provider primary | Out of scope |
| Historical migrations `20270305100000`–`20270305290000` | Audit trail of old multi-vehicle era | Not runtime after new migrate |
| Driver `savedVehiclesAdapter.ts`, `replacementDocumentsAdapter.ts`, unused StyleSheet keys in MyDocuments | Dead / residual code paths; locks prevent UI reintroduction | Not product-reachable |
| `forReplacement` param parsers with `&& false` | Hard-closed second-vehicle camera path | Closed |
| `driverComplianceAudit.ts` label `Primary vehicle` | Audit field label for historical column | Display-only audit |

---

## 2. Database invariants (in migrations — apply only after approval)

### 2.1 At most one current operational vehicle

```sql
CREATE UNIQUE INDEX vehicles_one_current_per_driver
  ON public.vehicles (driver_id)
  WHERE driver_id IS NOT NULL
    AND coalesce(operational_status, 'active') NOT IN ('archived', 'available_in_fleet');
```

Plus `trg_vehicles_single_current_guard` BEFORE INSERT — rejects a second non-archived vehicle.

**Prod today (pre-migrate):** `HAVING count(*) > 1` for non-archived → **0 drivers**.

### 2.2 Vehicle changes update the existing row

`submit_driver_vehicle_change_request` binds `resolve_current_vehicle_id`; stores `change_kind='in_place_update'`.  
`admin_decide_vehicle_change_request` on approve **UPDATE** the same `vehicles` row (no INSERT of a second operational vehicle).

### 2.3 Second operational vehicle blocked via API/RPC

- Insert trigger + unique index  
- Multi-vehicle RPCs return `FEATURE_REMOVED`  
- Shared assign / set-active / reactivate / return disabled

### 2.4 One current document per applicable type

Existing indexes (already in prod from earlier migrate family):

- `uniq_documents_driver_vehicle_type_current` — `(driver_id, document_type, vehicle_id) WHERE is_current AND vehicle_id IS NOT NULL`
- `uniq_documents_driver_type_current_no_vehicle` — `(driver_id, document_type) WHERE is_current AND vehicle_id IS NULL`

With single current vehicle, vehicle-scoped types collapse to one operational current per type.

### 2.5 Renewal supersedes previous current

`trg_documents_demote_current_before` + submit RPCs set prior row `is_current=false` / `superseded_by=<new>` — renewal does not create a second *current* logical document.

### 2.6 Superseded files / legal retention

- **Not hard-deleted** (plan non-goal: no hard-delete of historical vehicles/documents).
- Superseded rows remain `is_current=false` for audit/regulatory retention.
- Storage objects stay referenced by historical rows; Admin retire paths label “prior file retained in history”.
- “Cleanup” = removed from **eligibility / checklist / dispatch** (current-vehicle SSOT only), not physical purge.

---

## 3. Production reconciliation (live read-only 2026-11-29)

### 3.1 Fleet-wide

| Check | Result |
|---|---|
| Drivers with >1 non-archived operational vehicle | **0** |
| Open `vehicle_change_requests` | **0** (earlier audit) |

### 3.2 MK0007 — before → after (proposed migrate)

**Before (live)**

| Plate | Vehicle id | Status | Primary / trip-active |
|---|---|---|---|
| BG70NOF | `d87216e6-2953-4504-bd37-eabebbafbe6d` | active, approved | primary + trip-active |
| WZ17AB | `50f6f380-7d79-48df-97dd-d6289c0d1961` | archived, approved | false |
| WZMK7080 | `50da1746-021e-4bff-8d5e-a0aaeef68de9` | archived, rejected | false |
| WZBA166 | `9b7aef4f-fe59-4bc3-9a19-00c64f628e38` | archived, pending | false |

Current vehicle docs on BG70NOF (approved): MOT exp **2026-12-24**, PHV **2027-11-12**, insurance **2027-06-30**, V5 (no expiry).  
Archived WZ17AB docs exist with `is_current=false` (MOT/PHV/insurance/V5) — history only.

**After migrate (proposed — no status/expiry mutation)**

- Chosen current: BG70NOF (`resolve_current_vehicle_id` precedence)
- Archived rows stay archived; flags remain non-current
- Reconcile report: `chose_current` (no null-doc attach needed — vehicle docs already on BG70NOF)
- **Eligibility:** SSOT joins vehicle-scoped docs to **current vehicle only** → archived WZ17AB docs **cannot** affect dispatch  
- Approval statuses / expiry dates **unchanged**

### 3.3 MK0015 (Rana) — before → after (proposed migrate)

**Before (live)** — one vehicle only:

| Plate | Vehicle id | Status | Primary / trip-active |
|---|---|---|---|
| LT22KTU | `31b1e523-6cf9-4565-a5bb-2c95129c3471` | active, **pending** | primary; trip-active false |

Four vehicle-scoped current docs with `vehicle_id IS NULL` and `ambiguity_review_required=true` (statuses/expiries **as stored** — not fabricated):

| Type | Status | Expiry |
|---|---|---|
| `mot_certificate` | pending | 2027-10-30 |
| `phv_license` | pending | 2027-11-09 |
| `private_hire_insurance` | pending | 2027-10-31 |
| `v5_logbook` | pending | null |

No conflicting current vehicle-scoped docs already on LT22KTU.

**After migrate (proposed)**

- Attach all four to LT22KTU via `null_doc_attached` (safe — no type conflict on that vehicle)
- Clear `ambiguity_review_required` on attach
- **No re-upload required**; statuses remain **pending**; expiries unchanged
- Driver still needs Admin approval of vehicle + docs before Go Online (existing gates)

---

## 4. UI verification

### 4.1 Screenshots

| Surface | Status |
|---|---|
| Driver Vehicle / Update vehicle | **Blocked for live screenshot** — local Simulator boot shows RedBox (`EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN` missing). Evidence file: `docs/single-vehicle-evidence/driver-simulator-launch.png` (env failure, not product UI). |
| Driver My Documents | Same — requires authenticated Driver build with env + Metro of this branch |
| Admin Vehicles | **Blocked** — push to `main` would deploy old+new mix; local preview needs staff login. Code path verified: Suspend/Edit only; no Set Active/Assign/Return |
| Admin Driver Details Documents | Code path verified: one `currentVehicle` checklist via `selectDriverDetailsVehicle` + SA rules |

**Mandatory/optional once:** Driver `partitionDocumentsByMandatory` + Admin `buildDriverDetailsDocumentRows` / SA checklist composers key by document type once from assigned SA rules. Locks assert no dual replacement checklist.

**Owner action for visual sign-off:** run signed-in Driver + Admin against this branch (or review-branch Admin) after env is present; attach screenshots to this folder before production deploy.

### 4.2 Code assertions (locks)

- Checklist binds current vehicle (not trip-active null)
- My Documents: no replacement WhatsApp / `forReplacement=1`
- Vehicles: Suspend + Edit only

---

## 5. Remaining Driver P0 defects

| Item | Status |
|---|---|
| **MK006** Android audible alert without timely visible offer card / delayed offer rendering | **OPEN — not fixed by single-vehicle work.** Prior audit: push + audio fire; card/hydration lag. Requires dedicated ride-offer presentation fix. |
| Driver auth lifecycle + blank-map corrections | **PRESERVED** — `9ace19facfffb823485ed6c37fafda679c92ae91` (`fix(driver): Phase 2 auth lifecycle SSOT and blank-map recovery`). Single-vehicle diffs do not touch those paths. |
| **guard-onboarding-login** session-scoped revocation | **COMPLETE (prior)** — Admin `69a913f5df415c42314149fc7234a3b8580b39f2` (`fix(auth): revoke only the current session on onboarding login block`). Edge uses `admin.signOut(token, adminSignOutScope)` with `#GUARD-ONBOARDING-SESSION-REVOKE` — never global. |

---

## 6. Deployment readiness

### 6.1 Local regression (this change set)

| Suite | Result |
|---|---|
| Admin single-vehicle locks | 14 passed |
| Driver vehicle/document locks | 13 passed |
| Driver GitHub CI `master` | **success** — https://github.com/awehliye44-create/onecab-driver-native/actions/runs/46276080671 (regression job + Android merged manifest) |
| Admin GitHub CI on review branch | Not auto-run (CI `push` listens to `main` only); open PR to run CI before merge |

### 6.2 Commit SHAs

| Repo | Ref | SHA |
|---|---|---|
| `admin-new` | local `main` + remote `single-vehicle-architecture` (not `origin/main`) | tip `5e3b0627b578584fc05cc97d9dcbe68f79f18e43` (feature `119aba9938dcd9d361e165f197cfabcb7d0477d9`) |
| `onecab-driver-native` | `master` / `origin/master` | `3f33771e430b6979da57797243b8e8d618ef9444` |
| Preserved Driver auth/map | prior | `9ace19facfffb823485ed6c37fafda679c92ae91` |
| Preserved guard-onboarding session revoke | prior Admin | `69a913f5df415c42314149fc7234a3b8580b39f2` |

### 6.3 Migration safety

1. Reconcile is **non-destructive** (archive non-current; attach null docs only when no conflict; else flag ambiguity).
2. No hard deletes of vehicles/documents.
3. Dual-read via `resolve_current_vehicle_id` aliases old `resolve_trip_active_vehicle_id` / `resolve_vehicle_document_target`.
4. Apply order: `20270307100000` then `20270307110000`.
5. Pre-check: confirm still 0 multi-current drivers; review `vehicle_single_reconcile_report` after apply.
6. Rollback: restore prior RPC definitions from `20270305*` family + drop new indexes/triggers (prepare explicit rollback SQL before prod apply — not executed here).

### 6.4 Backward compatibility with installed Driver apps

- In-place VCR response still returns request JSON; older clients that expected a *new* vehicle id after approve will see the **same** vehicle id updated — safer than creating a second vehicle.
- FEATURE_REMOVED RPCs only hit Admin tools; Driver never called set-active/shared-assign.
- Old Driver builds that still show replacement UI would call submit paths that now stamp **current** vehicle — do not OTA until UI branch is shipped; prefer **native/OTA together** after Admin+DB.

### 6.5 Deployment order (when approved)

1. DB migrate (`20270307100000` → `20270307110000`) + verify reconcile report  
2. Deploy Edge shared eligibility (with Admin functions bundle as usual)  
3. Deploy Admin Pages (explicit `main` push or workflow_dispatch)  
4. Driver OTA / store build **only after** Admin+DB live (explicit owner approval; no auto OTA on git push)

### 6.6 Rollback plan

1. Revert Admin Pages deploy to previous Pages artifact / prior commit  
2. Revert Edge function bundle  
3. DB: re-enable prior multi-vehicle RPC bodies from last known-good migration only if needed for emergency Admin ops; **do not** un-archive MK007 history without owner decision  
4. Driver: republish previous OTA channel update

### 6.7 Explicit non-deploys this session

- No `supabase db push`  
- No Edge deploy  
- No Driver OTA / EAS  
- No Admin `main` push (Pages gate)

---

## 7. Git actions (this session)

| Repo | Action | Result |
|---|---|---|
| `admin-new` | Commit on local `main`; push **`single-vehicle-architecture` only** | tip `5e3b0627` on review branch; **`origin/main` not updated** (Pages gate) |
| `onecab-driver-native` | Commit + push `master` | `3f33771e` on `origin/master` |

Admin review branch: https://github.com/awehliye44-create/admin-new/tree/single-vehicle-architecture  
Driver CI run: https://github.com/awehliye44-create/onecab-driver-native/actions/runs/46276080671  

Full report path (also on review branch): `docs/single-vehicle-predeploy-report.md`
