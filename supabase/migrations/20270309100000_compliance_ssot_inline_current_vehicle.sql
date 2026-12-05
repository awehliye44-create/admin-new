-- Fix: driver_document_compliance_ssot (security_invoker=true) called
-- public.resolve_current_vehicle_id(), which is service_role-only after
-- 20270308150000. Authenticated drivers then hit 42501 when hydrating My
-- Documents / compliance SSOT, while eligibility RPCs still work.
--
-- Permanent correction: inline the same single-vehicle predicate the resolver
-- uses. No EXECUTE grant restored. No SECURITY DEFINER wrapper. Vehicles RLS
-- ("Drivers can read own vehicles") continues to gate rows under the invoker.
-- Staff DEFINER readers (get_driver_document_compliance) still bypass RLS as
-- the function owner and remain unchanged.
--
-- Does NOT change onboarding_complete / eligibility outcomes for any driver.

CREATE OR REPLACE VIEW public.driver_document_compliance_ssot
WITH (security_invoker = true)
AS
WITH targets AS (
  SELECT
    dr_1.id AS driver_id,
    (
      SELECT v.id
        FROM public.vehicles v
       WHERE v.driver_id = dr_1.id
         AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
       LIMIT 1
    ) AS vehicle_id
  FROM public.drivers dr_1
),
current_docs AS (
  SELECT
    d.driver_id,
    d.document_type,
    d.id AS document_id,
    d.status,
    d.expiry_date,
    d.file_url,
    d.updated_at,
    d.is_current,
    d.superseded_by,
    d.vehicle_id
  FROM public.documents d
  JOIN targets t ON t.driver_id = d.driver_id
  WHERE d.is_current = true
    AND (
      NOT public.is_vehicle_scoped_document_slug(d.document_type)
      OR (
        t.vehicle_id IS NOT NULL
        AND (
          d.vehicle_id = t.vehicle_id
          OR d.vehicle_id IS NULL
        )
      )
    )
),
today_london AS (
  SELECT (now() AT TIME ZONE 'Europe/London'::text)::date AS today
)
SELECT
  dr.id AS driver_id,
  dt.id AS document_type_id,
  dt.slug AS document_type_key,
  dt.name AS display_name,
  dt.is_required,
  dt.has_expiry,
  cd.document_id,
  cd.status AS approval_status,
  cd.expiry_date,
  cd.file_url,
  cd.updated_at AS last_updated_at,
  cd.superseded_by AS replacement_document_id,
  COALESCE(cd.is_current, false) AS is_current,
  cd.document_id IS NOT NULL AND cd.is_current = false AS is_superseded,
  public.document_type_renewal_open_days(dt.reminder_days_before_expiry) AS renewal_open_days,
  CASE
    WHEN cd.expiry_date IS NULL THEN NULL::integer
    ELSE cd.expiry_date - ((SELECT today_london.today FROM today_london))
  END AS days_until_expiry,
  CASE
    WHEN cd.document_id IS NULL THEN 'missing'::text
    WHEN lower(COALESCE(cd.status, ''::text)) = ANY (ARRAY['rejected'::text, 'declined'::text]) THEN 'rejected'::text
    WHEN lower(COALESCE(cd.status, ''::text)) = ANY (ARRAY['pending'::text, 'uploaded'::text, 'submitted'::text, 'under_review'::text]) THEN 'pending'::text
    WHEN dt.has_expiry AND cd.expiry_date IS NOT NULL AND cd.expiry_date < ((SELECT today_london.today FROM today_london)) THEN 'expired'::text
    WHEN dt.has_expiry AND cd.expiry_date IS NOT NULL AND lower(COALESCE(cd.status, ''::text)) = 'approved'::text
         AND cd.expiry_date <= (((SELECT today_london.today FROM today_london))
               + make_interval(days => public.document_type_renewal_open_days(dt.reminder_days_before_expiry)))::date
      THEN 'expiring_soon'::text
    WHEN lower(COALESCE(cd.status, ''::text)) = 'approved'::text THEN 'approved_valid'::text
    ELSE 'pending'::text
  END AS expiry_status,
  CASE
    WHEN cd.document_id IS NULL THEN 'missing'::text
    WHEN lower(COALESCE(cd.status, ''::text)) = ANY (ARRAY['rejected'::text, 'declined'::text]) THEN 'rejected'::text
    WHEN lower(COALESCE(cd.status, ''::text)) = ANY (ARRAY['pending'::text, 'uploaded'::text, 'submitted'::text, 'under_review'::text]) THEN 'pending_review'::text
    WHEN dt.has_expiry AND cd.expiry_date IS NOT NULL AND cd.expiry_date < ((SELECT today_london.today FROM today_london)) THEN 'expired'::text
    WHEN dt.has_expiry AND cd.expiry_date IS NOT NULL AND lower(COALESCE(cd.status, ''::text)) = 'approved'::text
         AND cd.expiry_date <= (((SELECT today_london.today FROM today_london))
               + make_interval(days => public.document_type_renewal_open_days(dt.reminder_days_before_expiry)))::date
      THEN 'expiring'::text
    WHEN lower(COALESCE(cd.status, ''::text)) = 'approved'::text THEN 'valid'::text
    ELSE 'pending_review'::text
  END AS renewal_state,
  CASE
    WHEN cd.document_id IS NULL THEN true
    WHEN lower(COALESCE(cd.status, ''::text)) = ANY (ARRAY['rejected'::text, 'declined'::text]) THEN true
    WHEN lower(COALESCE(cd.status, ''::text)) = ANY (ARRAY['pending'::text, 'uploaded'::text, 'submitted'::text, 'under_review'::text]) THEN false
    WHEN dt.has_expiry AND cd.expiry_date IS NOT NULL AND cd.expiry_date < ((SELECT today_london.today FROM today_london)) THEN true
    WHEN dt.has_expiry AND cd.expiry_date IS NOT NULL AND lower(COALESCE(cd.status, ''::text)) = 'approved'::text
         AND (cd.expiry_date - ((SELECT today_london.today FROM today_london)))
             <= public.document_type_renewal_open_days(dt.reminder_days_before_expiry)
      THEN true
    ELSE false
  END AS can_upload_replacement,
  dt.is_required AND (
    cd.document_id IS NULL
    OR (lower(COALESCE(cd.status, ''::text)) = ANY (ARRAY['rejected'::text, 'declined'::text]))
    OR (dt.has_expiry AND cd.expiry_date IS NOT NULL AND cd.expiry_date < ((SELECT today_london.today FROM today_london)))
  ) AS blocks_online
FROM public.drivers dr
CROSS JOIN public.document_types dt
LEFT JOIN current_docs cd
  ON cd.driver_id = dr.id AND cd.document_type = dt.slug
WHERE dt.is_active = true
  AND (dt.is_required = true OR cd.document_id IS NOT NULL);

COMMENT ON VIEW public.driver_document_compliance_ssot IS
  'Driver document compliance for the invoker. security_invoker so documents/drivers/vehicles RLS applies. Current vehicle resolved via inline vehicles subquery (same predicate as resolve_current_vehicle_id) — does not require EXECUTE on that service_role-only RPC. Drivers read own profile; staff read through get_driver_document_compliance.';

-- Preserve post-08150000 posture: resolver stays service_role-only.
REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_current_vehicle_id(uuid) TO service_role;

-- View privileges unchanged from document_link_security posture.
REVOKE ALL ON TABLE public.driver_document_compliance_ssot FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.driver_document_compliance_ssot TO authenticated, service_role;
