# Single-vehicle architecture — FINAL pre-deployment verification report

**Date:** 2026-11-29  
**Status:** Verification complete on isolated local DB + green CI. **NOT approved for production deploy.**

**Do not:** production `supabase db push`, Edge deploy, Admin `main` merge/push (Pages auto-deploy), Driver OTA.

**Preserved:** Financial freeze, Atomic STOP, Customer B2 @ 10%, performance suspension, Driver Phase 2 open.  
**Preserved runtime:** Driver authentication + blank-map corrections remain on Driver tip (see SHAs).

---

## 1. CI results (exact SHAs)

| Repo | Branch | Tip SHA | CI | URL |
|---|---|---|---|---|
| **Admin** `admin-new` | `single-vehicle-architecture` (PR #150) | `345a84fd54c48e371b73a6a0e4d50f24b15be1c4` *(pre-cleanup-hardening tip that went green)* | **SUCCESS** — Build · SSOT + PostgreSQL gates | https://github.com/awehliye44-create/admin-new/actions/runs/46279958302 |
| **Driver** `onecab-driver-native` | `master` | `5fd99b4f99c0d4cbe35b46dabdc40a18f4c111ac` | **SUCCESS** — Offer/fare/waiting/OTA locks + Android MESSAGING_EVENT | https://github.com/awehliye44-create/onecab-driver-native/actions/runs/46278187438 |

PR #150: https://github.com/awehliye44-create/admin-new/pull/150

**Note:** Follow-up Admin commits after `345a84fd` (cleanup consumer / overwrite lock / `has_expiry` fix) must re-run PR CI before merge. Do not merge on a red tip.

**Why emails fired earlier:** GitHub Actions failure notifications. Root causes fixed on the review branch were (1) FEATURE_REMOVED recreate without DROP, (2) AUTHORISED harness sessions missing `provider_order_id` (also failing on `main`).

---

## 2. Migration dry-run (isolated local Supabase — NOT production)

**Target:** local Postgres `127.0.0.1:54322` (project ref local).  
**Applied:**

1. `20270307100000_single_vehicle_architecture.sql`
2. `20270307110000_single_vehicle_inplace_update_and_invariants.sql`
3. `20270307120000_document_inplace_overwrite_and_one_current_type.sql`

**Representative fixtures (synthetic, not live prod rows):**

| Case | Fixture |
|---|---|
| MK007 mirror | Current vehicle **BG70NOF**; archived **WZ17AB** with wrongly-current docs |
| MK0015 mirror | Current vehicle **LT22KTU**; four null-vehicle pending vehicle-scoped docs |

### Verified outcomes

| Requirement | Result |
|---|---|
| One operational current vehicle per driver | **PASS** — `resolve_current_vehicle_id(MK007)=BG70NOF` |
| One logical current document per driver+type | **PASS** — dual currents demoted (`UPDATE 15` on local seed); unique index `uniq_documents_one_current_per_driver_type` |
| Vehicle updates modify existing row | **PASS (path)** — `submit_driver_vehicle_change_request` returns `change_kind=in_place_update` and `requested_vehicle_id=BG70NOF` (same id). Direct UPDATE of approved vehicle correctly blocked by `check_vehicle_not_approved`. |
| Document renewal modifies existing row | **PASS** — `submit_driver_document` returned same `document_id` (`…0000d3`), `mode=in_place_overwrite`, status→`pending`, row count unchanged |
| Failed uploads preserve existing document | **PASS** — missing storage → `STORAGE_OBJECT_MISSING`; MOT file/status preserved |
| Concurrent uploads cannot create duplicates | **PASS** — second current INSERT raises `DOCUMENT_CURRENT_EXISTS` / `unique_violation` |
| Migration reruns / recovery safe | **PASS** — `CREATE … IF NOT EXISTS`, `DROP FUNCTION IF EXISTS` before FEATURE_REMOVED recreate, queue upserts idempotent |
| Existing trip records unaffected | **PASS** — trips **13 → 13** |

**Harness:** `supabase/tests/single_vehicle_predeploy_dryrun.sql` → `SINGLE_VEHICLE_DRYRUN_OK`.

**Fixes discovered during dry-run (folded into `20270307120000` before any prod apply):**

- `document_types.has_expiry` (not `requires_expiry`)
- `enforce_document_lock` bypass via `onecab.document_inplace_overwrite` for SECURITY DEFINER submit only
- INSERT of a second current rejected (no demote-accumulate)
- Storage cleanup must use **Storage API** (direct `storage.objects` DELETE forbidden)

---

## 3. Document overwrite + cleanup verification

### Overwrite path

1. Validate `storage.objects` exists → else `STORAGE_OBJECT_MISSING` (no row mutation)  
2. `set_config('onecab.document_inplace_overwrite','1')` then `SELECT … FOR UPDATE`  
3. **UPDATE** same `documents` row  
4. Side attachment **UPDATE** in place  
5. Prior path enqueued on `document_storage_cleanup_queue`  
6. Edge consumer deletes via Storage API

### Cleanup queue — operational properties

| Property | Implementation |
|---|---|
| Operational consumer | Edge `process-document-storage-cleanup` + pg_cron every 5 min (`document-storage-cleanup-every-5-min`) |
| Bounded retries | `attempts` then `abandoned_at` at **10** |
| Idempotent enqueue | Partial unique `(bucket_id, object_path)` where pending |
| Automatic recovery | Cron re-claims abandoned≠true pending rows; SKIP LOCKED |
| Never delete current file | `document_storage_path_is_current_reference` → `skipped_still_current_reference` (**proven locally** on renew path) |

**Local proof:** enqueue of live renew path → processed with `skipped_still_current_reference`. SQL DELETE of superseded path failed with Storage API restriction → confirms Edge consumer is mandatory.

**Deploy note:** Edge function is **in repo only** — not deployed. Cron is inert until Edge + vault `service_role_key` exist in the target project.

### Cleanup plan for existing superseded records/objects

1. **Operational policy:** one current logical document per driver+type; no indefinite operational history feature.  
2. **Legal retention:** no statute-cited PHV retention years found in-repo. If Admin/compliance requires a hold, **export/hold outside** `documents` / Storage before queue drain.  
3. **After migrate:**  
   - Rows with `is_current=false` are audit residue only (not shown for eligibility).  
   - Orphan storage objects not referenced by any current `file_url` / attachment → enqueue → Edge delete.  
   - Abandoned queue rows (`abandoned_at`) → ops review, then re-enqueue or manual Storage delete.  
4. **Do not** retain unnecessary historical document **versions** as a product feature.

---

## 4. Production case verification

### MK007 (BG70NOF only) — isolated mirror

| | Before migrate | After migrate |
|---|---|---|
| Current vehicle | BG70NOF (`is_trip_active`) | `resolve_current_vehicle_id` → BG70NOF |
| Archived WZ17AB docs | wrongly `is_current=true` | `is_current=false` (**0** archived still current) |
| Currents on BG70NOF | dual-type pollution with archive | **2** currents on BG70NOF only; no dual types |

Archived vehicle documents **do not** remain current and therefore **cannot** affect current-vehicle eligibility SSOT after migrate.

**Live prod eligibility JSON before/after** was not re-queried in this pass (no production DB). Prior fleet audit (0 multi-current drivers) stands; apply the same eligibility RPC capture on staging/prod **read-only** at cutover.

### MK0015 (LT22KTU) — isolated mirror

| | Result |
|---|---|
| Four null-vehicle pending docs | Attached to **LT22KTU** (`on_lt22=4`, `still_null=0`) |
| Status | All remain **`pending`** (no fabricated approvals) |
| Expiry | Unchanged (`expiry_ok=true`) |
| Uploads | None required — vehicle_id attach only |

### MK006 — Driver tip `5fd99b4`

| Scenario | Evidence |
|---|---|
| Foreground push / onlineIntent false | `handoffRestore` present path; lock test **PASS** |
| Background wake | Android early receipt + `resumePendingRideOffers` on fetch miss |
| Stale socket / reconnect | handoffRestore when `!onlineIntent`; fetch miss → resume |
| Fetch failure | `noteOfferReceiveOutcome(..., 'fetch_miss')` + resume |
| Duplicate delivery | existing receive outcome / coordinator gates (unchanged) |
| Eligibility / assignment | Still `fetchRideOfferByIds` + `validateFetchedRideOffer` (server-authoritative) |
| Atomic accept + TTL | Untouched; Accept remains server-validated |

Lock: `mk006OfferCardPresentationLock.test.ts` — 3/3 passed locally on Driver tip.

---

## 5. Permanent removal evidence

**Driver deleted:** `savedVehiclesAdapter`, `replacementDocumentsAdapter`, `resolveReplacementSessionHydration`, `replacementCaptureSession/Draft`, `replacementDocumentUploadGate`, all `forReplacement` route machinery.

**Admin deleted wrappers:** `adminAssignSharedVehicle`, `adminReturnSharedVehicleAssignment`, `adminReactivateDriverVehicle`, `adminSetTripActiveVehicle`, `adminListOpenVehicleAssignments`.

**Server:** multi-vehicle RPCs return `FEATURE_REMOVED` (proven locally).

---

## 6. Remaining legacy — exact retirement plan

| Residual | Evidence-based reason | Retirement |
|---|---|---|
| DB columns `vehicles.is_primary`, `is_trip_active` | Derived flags on the single current row; unique partial indexes + `resolve_current_vehicle_id` still read them | **R1** After prod migrate + 1 release: Admin UI stop displaying badges. **R2** Follow-up migrate: keep columns as derived-only (triggers already set them). **R3** Later: DROP columns only after Edge/Admin/Driver stop selecting them |
| Admin UI reads (`Vehicles.tsx`, `DriverDetailsDialog`, `driverDetailsDocumentList`) | Compatibility while columns exist | Replace selection with `resolve_current_vehicle_id` / single non-archived vehicle in cleanup PR (evidence: ≤1 current after migrate) |
| Edge `.order('is_primary')` in `guest-trip-status`, `restore-active-trip`, `publish-customer-live-trip` | Display hydrate with ≤1 current | Follow-up Edge PR: select by `resolve_current_vehicle_id` or `is_trip_active` only; ship with Edge deploy window |
| Generated `types.ts` old RPC names | Regen after migrate applied | Regenerate post-migrate |
| FEATURE_REMOVED stub functions | Installed clients may still call | Keep ≥1 release; then `DROP FUNCTION` in follow-up migrate |
| `admin-payment-providers` `is_primary` | **Different domain** (payment provider), not vehicles | Out of scope — do not remove |
| Temporary compatibility | Only while columns/stubs exist | **Not indefinite** — track R1→R3 above |

---

## 7. Screenshots

| Screen | Status |
|---|---|
| Driver Vehicle | **Incomplete** — requires authenticated Driver session (local/staging). Existing: `docs/single-vehicle-evidence/driver-simulator-launch.png` (launch only) |
| Driver My Documents | **Incomplete** — auth required |
| Admin Vehicles | **Incomplete** — auth required |
| Admin Driver Details Documents | **Incomplete** — auth required |

**Do not** deploy production to obtain screenshots. Provide Owner staging/local credentials or an already-signed-in simulator/browser session to finish this section.

---

## 8. Installed-runtime compatibility

| Client | Tip | Expectation after DB migrate |
|---|---|---|
| Admin review build | PR #150 tip | Works with FEATURE_REMOVED + single current vehicle; no multi-vehicle controls |
| Driver `master` | `5fd99b4` | In-place vehicle change + document overwrite; MK006 handoffRestore |
| Older Admin/Driver | May call removed RPCs | Receive `FEATURE_REMOVED` / soft errors — no second vehicle created |

Auth + blank-map Driver fixes remain on `5fd99b4` lineage.

---

## 9. Deployment sequence (when Owner approves)

1. Confirm PR #150 CI green on the **final** Admin tip (including cleanup Edge + migration hardening).  
2. Confirm Driver CI green on deploy tip (currently `5fd99b4` if unchanged).  
3. **Backup** prod DB.  
4. Apply migrations **in order** on production: `…100000` → `…110000` → `…120000`.  
5. Deploy Edge `process-document-storage-cleanup` (cron already scheduled by migrate when pg_cron/vault present).  
6. Admin: merge PR → **only then** push/merge to `main` (Pages deploy).  
7. Driver: OTA/store release **after** DB migrate (so overwrite RPC exists).  
8. Capture live MK007 eligibility before/after read-only; confirm MK0015 attach if still null-vehicle.  
9. Drain cleanup queue; review `abandoned_at` rows.

---

## 10. Rollback / recovery

| Layer | Plan |
|---|---|
| **Before migrate** | Do not apply — no change |
| **After migrate, before Edge/Admin/Driver** | DB: keep migrate (forward-only). FEATURE_REMOVED stubs are safe. Pause cron job if needed. |
| **Document overwrite issues** | Failed submit leaves prior row; restore from Storage only if object retained; queue may hold old path |
| **Cleanup deletes too aggressively** | Current-ref guard + abandon; restore from backup/legal hold export if required |
| **Client** | Admin: revert merge / redeploy previous Pages. Driver: previous OTA. Multi-vehicle RPCs stay FEATURE_REMOVED until an explicit restore migrate (not provided — Owner FINAL is single-vehicle) |
| **Trips / payments** | Untouched by these migrates — no payment/financial rollback path required for this change |

---

## 11. Deploy gate checklist

- [x] Admin PR CI green (at `345a84fd`; re-check after hardening push)  
- [x] Driver CI green (`5fd99b4`)  
- [x] Isolated migration dry-run  
- [x] Cleanup consumer designed + current-ref proven  
- [ ] Authenticated screenshots  
- [ ] Owner approve  
- [ ] Production DB migrate  
- [ ] Edge deploy  
- [ ] Admin main merge  
- [ ] Driver OTA  

**Verdict:** Ready for Owner review of verification evidence. **Not** ready to deploy until screenshots + Owner approval + green CI on the final Admin tip that includes cleanup hardening.
