# FINAL deployment manifest — Owner approval required

**Status:** Ready for Owner decision. **Do not deploy until approved.**  
**Date:** 2026-11-29  
**Admin tip:** `e240bc9c` (docs) / verified green code tip `14b4d7523b1d5c0f8e7983485fef30fe005b4077`  
**Driver tip:** `5fd99b4f99c0d4cbe35b46dabdc40a18f4c111ac`  
**PR:** https://github.com/awehliye44-create/admin-new/pull/150  

**Unchanged freezes:** Financial freeze · Atomic STOP · Customer B2 @ 10% · Performance optimisation suspended · Driver Phase 2 open  

---

## A. Screenshot evidence

| Screen | File | Auth | Notes |
|---|---|---|---|
| Admin Vehicles | `docs/single-vehicle-evidence/admin-vehicles-authenticated.png` | Super Admin SA002 on **production** Admin Pages | Fleet list authenticated. Still shows legacy **Set Active** (expected — PR #150 UI not on `main` yet). |
| Admin Driver Details → Documents (MK007 / BG70NOF) | `docs/single-vehicle-evidence/admin-driver-details-documents-mk007.png` | Same | Documents scoped to **Active vehicle · BG70NOF**; SA checklist; no archived-vehicle currents shown for eligibility. |
| Admin Driver Details → Vehicles | `docs/single-vehicle-evidence/admin-driver-details-vehicles-mk007.png` | Same | **Vehicles (1)** — BG70NOF Primary/Active. |
| Driver Sign-in landing | `docs/single-vehicle-evidence/driver-sign-in-landing.png` | App reachable on simulator + Metro | App boots after Mapbox env restore. |
| Driver Vehicle | **BLOCKED** | Needs Owner Driver password / signed-in session | Simulator has no persisted auth session. |
| Driver My Documents | **BLOCKED** | Same | Cannot fabricate login. |

**Owner action to finish screenshots:** Sign in on simulator (or provide a non-prod Driver test account). Capture Vehicle + My Documents; no production deploy required.

---

## B. MK006 Android offer recovery regression

**Tip tested:** Driver `5fd99b4`  
**Automated suite (55/55 PASS):**

| Suite | Covers |
|---|---|
| `mk006OfferCardPresentationLock.test.ts` | Foreground push paints with `handoffRestore` when `onlineIntent===false`; does not hard-drop offline |
| `androidOfferAlertReliabilityLock.test.ts` | Android native alert ownership / reliability |
| `rideOfferForegroundOsGateLock.test.ts` | Foreground OS gate |
| `rideOfferRealtimeBindRaceLock.test.ts` | Realtime bind race / reconnect |
| `p0StaleOfferDiscardLock.test.ts` | Expired / withdrawn / assigned-elsewhere / non-searching discard |
| `nearExpiryAcceptLock.test.ts` | Accept TTL SSOT (`shouldClientRejectExpiredOffer`) |

**Behaviour matrix (code + locks — Accept remains server-validated; offer TTL unchanged):**

| Scenario | Result |
|---|---|
| Foreground push, `onlineIntent` false | Present with `handoffRestore`; log `ride_offer.foreground_present_without_online_intent` |
| Background / cold wake | Android early receipt; hydrate; OS heads-up when allowed |
| Stale socket | `handoffRestore` path; authoritative `fetchRideOfferByIds` |
| Reconnect / fetch miss | `fetch_miss` → `resumePendingRideOffers` |
| Duplicate delivery | Receive-outcome + coordinator refuse different/terminal offers |
| Expired / withdrawn / wrong assignment | `validateFetchedRideOffer` + `present_refused_terminal` / P0 discard reasons; Accept still server-gated |

**Not claimed:** Device-lab manual push campaign on a physical Android with this tip — Owner may still spot-check MK006 after OTA.

---

## C. Cleanup policy for **existing** superseded documents/files

Applies at/after migrate — not only future renewals.

1. **DB rows:** One-time reconcile demotes dual currents (`is_current=false`). Non-current rows remain as **audit residue only** (not eligibility). No operational history feature.  
2. **Eligibility:** Only current docs on `resolve_current_vehicle_id` + SA checklist. Archived-vehicle docs must not be current (MK007 dry-run + live Admin Documents show BG70NOF only).  
3. **Storage objects for existing superseded paths:**  
   - After migrate, run a **one-time enqueue** (service_role) of every `file_url` / attachment `storage_path` that is **not** referenced by any current document/attachment.  
   - Drain via Edge `process-document-storage-cleanup` until pending=0 (or only abandoned remain).  
4. **Legal hold:** No statute years in-repo. If compliance needs retention, **export/hold outside** operational Storage before enqueue/drain. Otherwise delete superseded binaries — do not keep them indefinitely.  
5. **DB history rows:** May remain until a later Owner-approved purge migrate; they must stay `is_current=false` and unused by eligibility.

---

## D. Abandoned-item monitoring & safe recovery

| Mechanism | Detail |
|---|---|
| Bound | `attempts` → `abandoned_at` at **10** |
| Never delete current | Claim RPC marks `skipped_still_current_reference` |
| Idempotent enqueue | Partial unique pending `(bucket_id, object_path)` |
| Consumer | pg_cron every 5 min → Edge Storage API delete → `complete_document_storage_cleanup` |
| Monitor (ops) | `SELECT id, bucket_id, object_path, attempts, last_error, enqueued_at FROM document_storage_cleanup_queue WHERE abandoned_at IS NOT NULL ORDER BY enqueued_at;` |
| Safe recovery | Inspect `last_error`; fix Storage/permissions; `UPDATE … SET abandoned_at=NULL, attempts=0` **only after** confirming path is not a current reference; cron reclaims |
| Alert (recommended post-deploy) | Daily count of abandoned > 0 → ops inbox (no new architecture required for cutover) |

---

## E. Backward compatibility — installed Driver runtimes

| Installed runtime | During coordinated cutover |
|---|---|
| Pre-`5fd99b4` Driver (still has replacement / multi-vehicle UI) | Multi-vehicle Admin RPCs return **`FEATURE_REMOVED`**. Document renew via old insert path hits **`DOCUMENT_CURRENT_EXISTS`** once a current exists — **must OTA Driver tip with or immediately after DB migrate**. |
| Tip `5fd99b4`+ | In-place vehicle change + in-place document overwrite + MK006 handoffRestore. Compatible with new RPCs. |
| Auth / blank-map | Already on `9ace19f`→`5fd99b4` lineage; preserve — do not roll back those commits. |

**Order constraint:** DB migrate **before or with** Driver OTA that understands in-place overwrite. Do not leave old Driver as sole fleet client after migrate.

---

## F. Required deployables (full set — not only cleanup Edge)

### F1. Database (production — Owner approve first)

1. Backup (see §G)  
2. Apply in order:  
   - `20270307100000_single_vehicle_architecture.sql`  
   - `20270307110000_single_vehicle_inplace_update_and_invariants.sql`  
   - `20270307120000_document_inplace_overwrite_and_one_current_type.sql`  

### F2. Edge functions (deploy after migrate; `_shared` ships with each)

| Function | Why |
|---|---|
| **`process-document-storage-cleanup`** | Queue consumer (Storage API) |
| **`validate-driver`** | Document eligibility via `driverDocumentEligibility` + `resolve_current_vehicle_id` |
| **`accept-offer`** | Offer accept path uses eligibility shared modules |
| **`auto-dispatch`** | Dispatch eligibility / online intent |
| **`scheduled-dispatch`** | Scheduled journey compliance / docs |
| **`scheduled-ride-action`** | Same compliance gate family |
| **`admin-scheduled-ride-action`** | Admin scheduled actions |
| **`send-driver-notification`** | Offer/notify fan-out eligibility |
| **`restore-active-trip`** | Session restore / hydrate (Driver reliability) |
| **`guard-onboarding-login`** | Session-scoped auth revoke (current session only) |
| **`bind-onecab-access-role`** | Session-scoped access role binding |
| **`guest-trip-status`** | Live trip hydrate (still orders `is_primary` — safe with ≤1 current; follow-up cleanup later) |

Any other Edge that imports `_shared/driverDocumentEligibility.ts` / `rideOfferDriverEligibility.ts` / `driverEligibility.ts` must be redeployed in the same window so they pick up current-vehicle SSOT.

### F3. Admin

- Merge PR #150 → `main` (GitHub Pages auto-deploy). **Not before** DB migrate if UI assumes FEATURE_REMOVED / single-vehicle RPCs. Recommended: migrate → Edge → Admin main → Driver OTA.

### F4. Driver

- OTA / store release tip **`5fd99b4`** (or later) including: single-vehicle UI, MK006, auth lifecycle (`9ace19f`), blank-map recovery, create-account email fix (`9f6049c`).

---

## G. Backup, migration recovery, post-deploy verification

### Backup (before migrate)

1. Supabase dashboard **physical backup** / PITR window confirmed.  
2. Logical export of: `vehicles`, `documents`, `document_attachments`, `vehicle_change_requests`, `drivers` (id, code), `storage.objects` listing for `driver-documents` (paths only).  
3. Record row counts + MK007 / MK0015 spot queries.

### Migration recovery

- Migrations are **forward-only**. Do not “un-apply”.  
- If migrate fails mid-file: restore from backup/PITR; fix; re-run.  
- If migrate succeeds but Edge lag: FEATURE_REMOVED + uniqueness still protect fleet; cleanup cron idle until Edge up.  
- If overwrite RPC misbehaves: pause Driver document renew UX; prior row preserved on `STORAGE_OBJECT_MISSING`; approved lock only bypassed under `onecab.document_inplace_overwrite`.

### Post-deploy verification (same day)

1. `resolve_current_vehicle_id` for MK007 → BG70NOF; archived docs not current.  
2. MK0015 null-vehicle docs attached / no pending null vehicle-scoped currents.  
3. Dual-current count = 0; unique index present.  
4. `submit_driver_document` in-place on a test driver (same `documents.id`).  
5. Cleanup: enqueue test superseded path → Edge deletes; current path skip; abandoned monitor = 0 or explained.  
6. Go-online eligibility for MK007 matches BG70NOF-only docs.  
7. Offer accept / expire still atomic; spot MK006 on one Android device if available.  
8. Admin Vehicles no longer offers Set Active / Assign after Pages deploy.  
9. Trips/payments untouched smoke (one completed trip capture path).

---

## H. Owner approval checklist

- [ ] Screenshots: Admin Vehicles + MK007 Documents/Vehicles reviewed  
- [ ] Driver Vehicle + My Documents screenshots after Owner sign-in (still open)  
- [ ] MK006 lock suite results accepted  
- [ ] Existing-superseded cleanup policy accepted  
- [ ] Abandoned monitoring/recovery accepted  
- [ ] Installed-runtime / OTA ordering accepted  
- [ ] Full Edge list (§F2) accepted — not cleanup-only  
- [ ] Backup + recovery + post-deploy plan accepted  
- [ ] **Approve production migrate + Edge + Admin main + Driver OTA**

**Until the boxes above are Owner-checked: no production DB push, no Edge deploy, no Admin main merge, no Driver OTA.**
