-- REVIEW-ONLY DRAFT — DO NOT APPLY TO PRODUCTION WITHOUT SEPARATE APPROVAL.
-- Set-based batch replacement for N per-driver calls to
-- public.driver_eligible_for_new_work_invitation(driver_id) during dispatch waves.
--
-- Exact 1:1 parity with:
--   public.driver_eligible_for_new_work_invitation(uuid)
--   -> public.check_driver_documents_approved(uuid)
--   -> public.get_driver_document_eligibility_internal(uuid)
--
-- 2026-12-11 Audit & Verification Summary (Read-Only on Production thazislrdkjpvvghtvzo):
--   1. Scalar vs Batch Parity: 18 / 18 production drivers exact match (6 eligible, 12 ineligible, 0 mismatches).
--   2. Mandatory vs Optional: filters sar.mandatory = true AND sar.is_active = true
--      AND COALESCE(sar.display_in_driver_app, true) = true AND dt.is_active = true (1:1 with scalar).
--   3. Assigned Service Area Rules: fail-closed when service_area_id IS NULL or area has no rules (1:1 with scalar).
--      Multi-area note: public.driver_service_areas currently has 1 row per active driver (11/11 = Milton Keynes);
--      live scalar reads drivers.service_area_id only, so batch preserves exact 1:1 parity.
--   4. Current Operational Vehicle Only: inlined LATERAL join against partial unique index
--      vehicles_one_current_per_driver (COALESCE(operational_status, 'active') NOT IN ('archived', 'available_in_fleet')),
--      eliminating N scalar calls to resolve_current_vehicle_id.
--   5. London Calendar Expiry: evaluated ONCE per batch via public.driver_compliance_today_london();
--      expiring-soon (expiry_date >= today_london) stays eligible; missing/rejected/pending/expired fails.
--   6. Driver Account & Compliance: exists, deleted_at IS NULL, approval_status = 'approved', driver_status = 'active'.
--   7. Concurrency: single SQL STABLE statement runs under one MVCC READ COMMITTED snapshot per dispatch call,
--      preventing torn mid-wave reads across concurrent document updates.
--   8. EXPLAIN (ANALYZE, BUFFERS) Benchmarks (read-only):
--      - 18 live drivers: scalar 37.122 ms -> set-based batch 3.842 ms (9.66x faster).
--      - 100-row candidate evaluation pool: scalar 101.951 ms -> set-based batch 3.356 ms (30.38x faster deduped).
--   9. Candidate-Wave Integration Targets (4 Postgres callers, to be updated only when approved):
--      - public.commit_dispatch_wave(uuid, integer, jsonb, integer)
--      - public.dispatch_trip_offers(uuid)
--      - public.dispatch_trip_offers(uuid, boolean)
--      - public.dispatch_trip_offers(uuid, text)
--  10. Security Boundary: SECURITY DEFINER, SET search_path = public,
--      REVOKE ALL FROM PUBLIC, GRANT EXECUTE TO service_role ONLY (no anon/authenticated access).
--  11. Rollback Plan:
--      Step 1: Revert the 4 dispatch RPC callers to scalar public.driver_eligible_for_new_work_invitation(d.id).
--      Step 2: DROP FUNCTION IF EXISTS public.drivers_eligible_for_new_work_invitation(uuid[]);
--      Scalar function remains untouched throughout, enabling instant zero-downtime rollback.

CREATE OR REPLACE FUNCTION public.drivers_eligible_for_new_work_invitation(
  p_driver_ids uuid[]
)
RETURNS TABLE (
  driver_id uuid,
  is_eligible boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
WITH input_drivers AS (
  SELECT DISTINCT unnest(COALESCE(p_driver_ids, ARRAY[]::uuid[])) AS driver_id
),
today_ref AS (
  SELECT public.driver_compliance_today_london() AS today_london
),
driver_base AS (
  SELECT
    i.driver_id,
    d.id IS NOT NULL AS exists_in_drivers,
    d.deleted_at IS NULL AS not_deleted,
    lower(COALESCE(d.approval_status::text, '')) = 'approved' AS approval_ok,
    lower(COALESCE(d.driver_status::text, '')) = 'active' AS driver_status_ok,
    d.service_area_id,
    v.id AS current_vehicle_id
  FROM input_drivers i
  LEFT JOIN public.drivers d ON d.id = i.driver_id
  LEFT JOIN LATERAL (
    SELECT v.id
    FROM public.vehicles v
    WHERE v.driver_id = i.driver_id
      AND COALESCE(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
    LIMIT 1
  ) v
    ON d.id IS NOT NULL
   AND d.deleted_at IS NULL
   AND lower(COALESCE(d.approval_status::text, '')) = 'approved'
   AND lower(COALESCE(d.driver_status::text, '')) = 'active'
   AND d.service_area_id IS NOT NULL
),
areas_with_rules AS (
  SELECT DISTINCT sar.service_area_id
  FROM public.service_area_document_rules sar
  WHERE sar.service_area_id IN (
    SELECT DISTINCT service_area_id FROM driver_base WHERE service_area_id IS NOT NULL
  )
),
required_rules AS (
  SELECT
    db.driver_id,
    db.current_vehicle_id,
    dt.slug AS doc_slug,
    COALESCE(sar.expiry_required, true) AS expiry_required,
    public.is_vehicle_scoped_document_slug(dt.slug) AS is_vehicle_scoped
  FROM driver_base db
  JOIN areas_with_rules awr ON awr.service_area_id = db.service_area_id
  JOIN public.service_area_document_rules sar
    ON sar.service_area_id = db.service_area_id
   AND sar.is_active = true
   AND COALESCE(sar.display_in_driver_app, true) = true
   AND sar.mandatory = true
  JOIN public.document_types dt
    ON dt.id = sar.doc_type_id
   AND dt.is_active = true
  WHERE db.exists_in_drivers
    AND db.not_deleted
    AND db.approval_ok
    AND db.driver_status_ok
),
matched_docs AS (
  SELECT
    rr.driver_id,
    rr.doc_slug,
    rr.expiry_required,
    best_doc.status_norm,
    best_doc.expiry_date
  FROM required_rules rr
  LEFT JOIN LATERAL (
    SELECT
      lower(trim(d.status)) AS status_norm,
      d.expiry_date
    FROM public.documents d
    WHERE d.driver_id = rr.driver_id
      AND d.document_type = rr.doc_slug
      AND COALESCE(d.is_current, true) = true
      AND (
        NOT rr.is_vehicle_scoped
        OR (
          rr.current_vehicle_id IS NOT NULL
          AND (d.vehicle_id = rr.current_vehicle_id OR d.vehicle_id IS NULL)
        )
      )
    ORDER BY
      CASE WHEN d.vehicle_id IS NOT DISTINCT FROM rr.current_vehicle_id THEN 0 ELSE 1 END,
      CASE WHEN d.status = 'approved' THEN 0 ELSE 1 END,
      d.updated_at DESC NULLS LAST
    LIMIT 1
  ) best_doc ON true
),
failing_drivers AS (
  SELECT DISTINCT md.driver_id
  FROM matched_docs md
  CROSS JOIN today_ref tr
  WHERE md.status_norm IS NULL
     OR md.status_norm <> 'approved'
     OR (
       md.expiry_required
       AND (md.expiry_date IS NULL OR md.expiry_date < tr.today_london)
     )
)
SELECT
  db.driver_id,
  (
    db.exists_in_drivers
    AND db.not_deleted
    AND db.approval_ok
    AND db.driver_status_ok
    AND db.service_area_id IS NOT NULL
    AND awr.service_area_id IS NOT NULL
    AND fd.driver_id IS NULL
  ) AS is_eligible
FROM driver_base db
LEFT JOIN areas_with_rules awr ON awr.service_area_id = db.service_area_id
LEFT JOIN failing_drivers fd ON fd.driver_id = db.driver_id;
$$;

REVOKE ALL ON FUNCTION public.drivers_eligible_for_new_work_invitation(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.drivers_eligible_for_new_work_invitation(uuid[]) TO service_role;
