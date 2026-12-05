# Compliance SSOT inline vehicle — security report (pre-deploy)

**Status:** Correction authored; **not deployed**. Awaiting explicit deploy approval.  
**Migration:** `supabase/migrations/20270309100000_compliance_ssot_inline_current_vehicle.sql`  
**Lock:** `src/lib/__tests__/complianceSsotInlineCurrentVehicleLock.test.ts`

## Confirmed defects (production)

### A. `resolve_current_vehicle_id` permission (client hydrate)

- Live grants: `resolve_current_vehicle_id(uuid)` → **service_role EXECUTE only** (post `20270308150000`).
- `driver_document_compliance_ssot` is `security_invoker=true` and still called `resolve_current_vehicle_id(dr.id)` in the `targets` CTE.
- Authenticated Driver SELECT on the view → **42501 permission denied** while hydrating documents/compliance.
- This is a **view/RPC grant mismatch**, not an eligibility logic bug.

### B. MK0006 `authenticated_pending_onboarding`

Authoritative row (`drivers` + `get_driver_document_eligibility_internal`):

| Field | Value |
| --- | --- |
| driver_code | MK0006 |
| driver_status | active |
| approval_status | approved |
| onboarding_complete | **false** |
| documents_approved | **false** |
| current vehicle | `e953c1d2-…` / BG70NO (approved, trip-active) |
| eligibility code | **DOCUMENTS_EXPIRED** |
| document_status | expired_required |
| expired | **phv_license** |
| expiring soon | phl_license |
| missing (eligibility) | none |
| service area | Milton Keynes |

Pending-onboarding / offline soft-blocker behaviour for MK0006 is **correct** for expired PHV. Do **not** flip `onboarding_complete` or eligibility to hide the SSOT permission defect.

## Causal relationship

**Not causal.** Two independent issues:

1. Permission error → SSOT view hydrate failure (UI warning / incomplete document list).
2. Pending onboarding → authoritative expired required document (`phv_license`).

Eligibility DEFINER path still resolves `current_vehicle_id` and returns DOCUMENTS_EXPIRED. Fixing the view does **not** make MK0006 document-eligible.

## Correction (narrow)

- Recreate `driver_document_compliance_ssot` with the same shape.
- Replace `resolve_current_vehicle_id(dr_1.id)` with an **inline** subquery matching the resolver predicate:
  - `vehicles.driver_id = driver`
  - `coalesce(operational_status,'active') NOT IN ('archived','available_in_fleet')`
  - `LIMIT 1` (single-vehicle invariant).
- Keep `security_invoker = true`.
- Re-assert: **no** authenticated EXECUTE on `resolve_current_vehicle_id`; service_role only.
- No new SECURITY DEFINER function; no cross-driver exposure wrapper.

## Security verification (pre-deploy checklist)

| Check | Expected |
| --- | --- |
| View option | `security_invoker = true` |
| View body | No `resolve_current_vehicle_id(` call |
| Vehicles access | RLS “Drivers can read own vehicles” (`driver_id ∈ drivers where user_id = auth.uid()`) |
| Drivers / documents | Existing RLS unchanged |
| `resolve_current_vehicle_id` grants | service_role only; authenticated revoked |
| Cross-driver read via view | Impossible for authenticated (RLS on drivers + vehicles + documents) |
| Staff path | `get_driver_document_compliance` DEFINER unchanged |
| Eligibility / onboarding | Unchanged; MK0006 remains DOCUMENTS_EXPIRED until PHV renewed + Admin approve |
| Accept / payment / OTA / auth | Untouched |

## Post-deploy verification (when approved)

1. As MK0006 JWT: `select count(*) from driver_document_compliance_ssot` succeeds (no 42501).
2. As MK0006: eligibility still `DOCUMENTS_EXPIRED` / `onboarding_complete=false`.
3. As another driver JWT: cannot see MK0006 SSOT rows.
4. `has_function_privilege('authenticated','resolve_current_vehicle_id(uuid)','execute')` = false.
5. Staff compliance RPC still returns MK0006 rows including vehicle-scoped docs for BG70NO.

## Out of scope

- Manual eligibility / onboarding flips for MK0006
- Re-granting authenticated EXECUTE on the resolver
- Customer app / Driver native store submission
- OTP failure-recovery programme
