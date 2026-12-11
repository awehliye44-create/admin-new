-- REVIEW-ONLY DRAFT — DO NOT APPLY WITHOUT SEPARATE APPROVAL.
-- Set-based batch replacement for N per-driver calls to
-- public.driver_eligible_for_new_work_invitation(driver_id) during dispatch waves.
--
-- Exact 1:1 parity with:
--   public.driver_eligible_for_new_work_invitation(uuid)
--   -> public.check_driver_documents_approved(uuid)
--   -> public.get_driver_document_eligibility_internal(uuid)
--
-- Eliminates N repeated admin_settings queries, N md5(string_agg) rule hashes,
-- and ~10*N per-document-type correlated queries during dispatch candidate filtering.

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
    CASE
      WHEN d.id IS NOT NULL
       AND d.deleted_at IS NULL
       AND lower(COALESCE(d.approval_status::text, '')) = 'approved'
       AND lower(COALESCE(d.driver_status::text, '')) = 'active'
       AND d.service_area_id IS NOT NULL
      THEN public.resolve_current_vehicle_id(i.driver_id)
      ELSE NULL
    END AS current_vehicle_id
  FROM input_drivers i
  LEFT JOIN public.drivers d ON d.id = i.driver_id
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
