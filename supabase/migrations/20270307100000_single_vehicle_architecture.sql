-- Single-vehicle architecture (owner FINAL REQUIREMENT)
-- ONE DRIVER → ONE CURRENT VEHICLE → ONE SA CHECKLIST → ONE ELIGIBILITY DECISION
-- History retained for audit only; never selectable / switchable / reinstatable.
-- No blind deletes. Optional docs never block eligibility.

BEGIN;

-- ---------------------------------------------------------------------------
-- 0) Reconcile audit table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.vehicle_single_reconcile_report (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid NOT NULL REFERENCES public.drivers(id),
  chosen_vehicle_id uuid REFERENCES public.vehicles(id),
  candidate_vehicle_ids uuid[] NOT NULL DEFAULT '{}',
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS vehicle_single_reconcile_report_driver_idx
  ON public.vehicle_single_reconcile_report (driver_id, created_at DESC);

COMMENT ON TABLE public.vehicle_single_reconcile_report IS
  'Audit of single-vehicle reconcile choices. Historical vehicles/docs are never deleted.';

-- ---------------------------------------------------------------------------
-- 1) Authoritative current vehicle resolver
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_current_vehicle_id(p_driver_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_id uuid;
  v_count integer;
BEGIN
  IF p_driver_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT count(*) INTO v_count
    FROM public.vehicles v
   WHERE v.driver_id = p_driver_id
     AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet');

  IF v_count = 1 THEN
    SELECT v.id INTO v_id
      FROM public.vehicles v
     WHERE v.driver_id = p_driver_id
       AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
     LIMIT 1;
    RETURN v_id;
  END IF;

  SELECT v.id INTO v_id
    FROM public.vehicles v
   WHERE v.driver_id = p_driver_id
     AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
     AND v.is_trip_active = true
   ORDER BY v.updated_at DESC NULLS LAST
   LIMIT 1;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;

  SELECT v.id INTO v_id
    FROM public.vehicles v
   WHERE v.driver_id = p_driver_id
     AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
     AND coalesce(v.is_primary, false) = true
   ORDER BY v.updated_at DESC NULLS LAST
   LIMIT 1;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;

  SELECT v.id INTO v_id
    FROM public.vehicles v
   WHERE v.driver_id = p_driver_id
     AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
     AND lower(coalesce(v.approval_status, '')) = 'approved'
   ORDER BY v.updated_at DESC NULLS LAST, v.created_at DESC NULLS LAST
   LIMIT 1;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;

  SELECT v.id INTO v_id
    FROM public.vehicles v
   WHERE v.driver_id = p_driver_id
     AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
   ORDER BY v.updated_at DESC NULLS LAST, v.created_at DESC NULLS LAST
   LIMIT 1;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_current_vehicle_id(uuid) TO authenticated, service_role;

-- Compatibility wrappers — same SSOT (no multi-vehicle selection).
CREATE OR REPLACE FUNCTION public.resolve_trip_active_vehicle_id(p_driver_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.resolve_current_vehicle_id(p_driver_id);
$$;

CREATE OR REPLACE FUNCTION public.resolve_vehicle_document_target(p_driver_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.resolve_current_vehicle_id(p_driver_id);
$$;

REVOKE ALL ON FUNCTION public.resolve_trip_active_vehicle_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_vehicle_document_target(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_trip_active_vehicle_id(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_vehicle_document_target(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2) Safe reconcile (no deletes)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_chosen uuid;
  v_candidates uuid[];
  v_doc record;
  v_conflict boolean;
BEGIN
  FOR r IN
    SELECT DISTINCT v.driver_id
      FROM public.vehicles v
     WHERE v.driver_id IS NOT NULL
  LOOP
    v_chosen := public.resolve_current_vehicle_id(r.driver_id);
    SELECT coalesce(array_agg(v.id ORDER BY v.created_at), '{}'::uuid[])
      INTO v_candidates
      FROM public.vehicles v
     WHERE v.driver_id = r.driver_id;

    IF v_chosen IS NULL THEN
      INSERT INTO public.vehicle_single_reconcile_report (driver_id, chosen_vehicle_id, candidate_vehicle_ids, action, details)
      VALUES (r.driver_id, NULL, v_candidates, 'no_current_vehicle', jsonb_build_object('note', 'manual_admin_required'));
      CONTINUE;
    END IF;

    -- Archive non-current operational vehicles (history only).
    UPDATE public.vehicles v
       SET operational_status = 'archived',
           is_trip_active = false,
           is_primary = false,
           updated_at = now()
     WHERE v.driver_id = r.driver_id
       AND v.id IS DISTINCT FROM v_chosen
       AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet');

    -- Authoritative flags on current only.
    UPDATE public.vehicles v
       SET is_trip_active = true,
           is_primary = true,
           updated_at = now()
     WHERE v.id = v_chosen;

    INSERT INTO public.vehicle_single_reconcile_report (driver_id, chosen_vehicle_id, candidate_vehicle_ids, action, details)
    VALUES (
      r.driver_id,
      v_chosen,
      v_candidates,
      'chose_current',
      jsonb_build_object('archived_others', true)
    );

    -- Attach null vehicle-scoped current docs when safe (Rana class).
    FOR v_doc IN
      SELECT d.id, d.document_type
        FROM public.documents d
       WHERE d.driver_id = r.driver_id
         AND coalesce(d.is_current, true) = true
         AND d.vehicle_id IS NULL
         AND public.is_vehicle_scoped_document_slug(d.document_type)
    LOOP
      SELECT EXISTS (
        SELECT 1 FROM public.documents x
         WHERE x.driver_id = r.driver_id
           AND x.document_type = v_doc.document_type
           AND x.vehicle_id = v_chosen
           AND coalesce(x.is_current, true) = true
           AND x.id IS DISTINCT FROM v_doc.id
      ) INTO v_conflict;

      IF v_conflict THEN
        UPDATE public.documents
           SET ambiguity_review_required = true,
               updated_at = now()
         WHERE id = v_doc.id;
        INSERT INTO public.vehicle_single_reconcile_report (driver_id, chosen_vehicle_id, candidate_vehicle_ids, action, details)
        VALUES (
          r.driver_id, v_chosen, v_candidates, 'null_doc_ambiguity',
          jsonb_build_object('document_id', v_doc.id, 'document_type', v_doc.document_type)
        );
      ELSE
        UPDATE public.documents
           SET vehicle_id = v_chosen,
               ambiguity_review_required = false,
               updated_at = now()
         WHERE id = v_doc.id;
        INSERT INTO public.vehicle_single_reconcile_report (driver_id, chosen_vehicle_id, candidate_vehicle_ids, action, details)
        VALUES (
          r.driver_id, v_chosen, v_candidates, 'null_doc_attached',
          jsonb_build_object('document_id', v_doc.id, 'document_type', v_doc.document_type)
        );
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

-- Ensure every driver with exactly one non-archived vehicle has current flags.
UPDATE public.vehicles v
   SET is_trip_active = true,
       is_primary = true,
       updated_at = now()
 WHERE v.id = public.resolve_current_vehicle_id(v.driver_id)
   AND (coalesce(v.is_trip_active, false) = false OR coalesce(v.is_primary, false) = false);

-- ---------------------------------------------------------------------------
-- 3) Compliance SSOT — current vehicle only (+ null-vehicle transition rows)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.driver_document_compliance_ssot
WITH (security_invoker = true)
AS
WITH targets AS (
  SELECT dr_1.id AS driver_id,
         public.resolve_current_vehicle_id(dr_1.id) AS vehicle_id
    FROM public.drivers dr_1
),
current_docs AS (
  SELECT d.driver_id,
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
SELECT dr.id AS driver_id,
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
       -- blocks_online uses catalog is_required; Driver/Admin still apply SA mandatory overlay.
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

-- ---------------------------------------------------------------------------
-- 4) Eligibility internal — current vehicle scope + SA active rules
--     (replace vehicle join only; keep existing classification body via recreate)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_driver_document_eligibility_internal(p_driver_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_service_area_id uuid;
  v_service_area_name text;
  v_rules_configured boolean;
  v_today_london date;
  v_warn_days integer := 7;
  v_required_slugs text[] := ARRAY[]::text[];
  v_missing text[] := ARRAY[]::text[];
  v_expired text[] := ARRAY[]::text[];
  v_pending text[] := ARRAY[]::text[];
  v_rejected text[] := ARRAY[]::text[];
  v_expiring text[] := ARRAY[]::text[];
  v_hash_parts text[] := ARRAY[]::text[];
  v_slug text;
  v_status text;
  v_expiry date;
  v_expiry_required boolean;
  v_approved_count integer := 0;
  v_required_count integer := 0;
  v_document_status text;
  v_compliance_hash text;
  v_rule_version text;
  v_should_open boolean;
  v_approved boolean;
  v_current_vehicle uuid;
BEGIN
  v_today_london := public.driver_compliance_today_london();
  v_current_vehicle := public.resolve_current_vehicle_id(p_driver_id);

  BEGIN
    SELECT GREATEST(
      1,
      COALESCE(
        (
          SELECT MAX(value::integer)
          FROM jsonb_array_elements_text(
            CASE
              WHEN jsonb_typeof(setting_value) = 'array' THEN setting_value
              ELSE '[]'::jsonb
            END
          ) AS t(value)
          WHERE value ~ '^\d+$'
        ),
        7
      )
    )
    INTO v_warn_days
    FROM public.admin_settings
    WHERE setting_key = 'document_expiry_reminder_days'
    LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    v_warn_days := 7;
  END;

  SELECT d.service_area_id, sa.name
  INTO v_service_area_id, v_service_area_name
  FROM public.drivers d
  LEFT JOIN public.service_areas sa ON sa.id = d.service_area_id
  WHERE d.id = p_driver_id;

  IF v_service_area_id IS NULL THEN
    v_compliance_hash := p_driver_id::text || '|none|service_area_not_assigned|';
    RETURN jsonb_build_object(
      'approved', false,
      'document_status', 'service_area_not_assigned',
      'code', 'DRIVER_SERVICE_AREA_NOT_ASSIGNED',
      'message', 'Driver has no assigned service area. Assign a service area before going online.',
      'service_area_id', null,
      'service_area_name', null,
      'required_documents', '[]'::jsonb,
      'missing_documents', '[]'::jsonb,
      'expired_documents', '[]'::jsonb,
      'pending_documents', '[]'::jsonb,
      'rejected_documents', '[]'::jsonb,
      'expiring_soon_documents', '[]'::jsonb,
      'compliance_hash', v_compliance_hash,
      'rule_version', 'none',
      'should_open_documents', true,
      'should_notify', false,
      'current_vehicle_id', v_current_vehicle
    );
  END IF;

  SELECT EXISTS(
    SELECT 1 FROM public.service_area_document_rules sar
    WHERE sar.service_area_id = v_service_area_id
  ) INTO v_rules_configured;

  SELECT COALESCE(
    md5(string_agg(
      sar.id::text || ':' || sar.is_active::text || ':' || sar.mandatory::text || ':' ||
      COALESCE(sar.display_in_driver_app, true)::text || ':' || COALESCE(sar.expiry_required, true)::text,
      ',' ORDER BY sar.id
    )),
    'empty'
  )
  INTO v_rule_version
  FROM public.service_area_document_rules sar
  WHERE sar.service_area_id = v_service_area_id;

  IF NOT v_rules_configured THEN
    v_compliance_hash := p_driver_id::text || '|' || v_service_area_id::text || '|rules_not_configured|' || v_rule_version;
    RETURN jsonb_build_object(
      'approved', false,
      'document_status', 'rules_not_configured',
      'code', 'SERVICE_AREA_DOCUMENT_RULES_NOT_CONFIGURED',
      'message', format(
        'Document rules are not configured for service area %s.',
        COALESCE(v_service_area_name, v_service_area_id::text)
      ),
      'service_area_id', v_service_area_id,
      'service_area_name', v_service_area_name,
      'required_documents', '[]'::jsonb,
      'missing_documents', '[]'::jsonb,
      'expired_documents', '[]'::jsonb,
      'pending_documents', '[]'::jsonb,
      'rejected_documents', '[]'::jsonb,
      'expiring_soon_documents', '[]'::jsonb,
      'compliance_hash', v_compliance_hash,
      'rule_version', v_rule_version,
      'should_open_documents', true,
      'should_notify', false,
      'current_vehicle_id', v_current_vehicle
    );
  END IF;

  FOR v_slug, v_expiry_required IN
    SELECT dt.slug, COALESCE(sar.expiry_required, true)
    FROM public.service_area_document_rules sar
    JOIN public.document_types dt ON dt.id = sar.doc_type_id
    WHERE sar.service_area_id = v_service_area_id
      AND sar.is_active = true
      AND COALESCE(sar.display_in_driver_app, true) = true
      AND sar.mandatory = true
      AND dt.is_active = true
    ORDER BY sar.sort_order NULLS LAST, dt.display_order NULLS LAST, dt.name
  LOOP
    v_required_count := v_required_count + 1;
    v_required_slugs := array_append(v_required_slugs, v_slug);

    SELECT d.status, d.expiry_date
    INTO v_status, v_expiry
    FROM public.documents d
    WHERE d.driver_id = p_driver_id
      AND d.document_type = v_slug
      AND COALESCE(d.is_current, true) = true
      AND (
        NOT public.is_vehicle_scoped_document_slug(v_slug)
        OR (
          v_current_vehicle IS NOT NULL
          AND (d.vehicle_id = v_current_vehicle OR d.vehicle_id IS NULL)
        )
      )
    ORDER BY
      CASE WHEN d.vehicle_id IS NOT DISTINCT FROM v_current_vehicle THEN 0 ELSE 1 END,
      CASE WHEN d.status = 'approved' THEN 0 ELSE 1 END,
      d.updated_at DESC NULLS LAST
    LIMIT 1;

    IF v_status IS NULL THEN
      v_missing := array_append(v_missing, v_slug);
      v_hash_parts := array_append(v_hash_parts, v_slug || ':missing:');
      CONTINUE;
    END IF;

    v_status := lower(trim(v_status));
    v_hash_parts := array_append(
      v_hash_parts,
      v_slug || ':' || v_status || ':' || COALESCE(v_expiry::text, '')
    );

    IF v_status IN ('rejected', 'declined', 'resubmission_required', 'resubmit_required', 'requires_resubmission') THEN
      v_rejected := array_append(v_rejected, v_slug);
      CONTINUE;
    END IF;

    IF v_expiry_required AND (v_expiry IS NULL OR v_expiry < v_today_london) THEN
      v_expired := array_append(v_expired, v_slug);
      CONTINUE;
    END IF;

    IF v_status = 'approved' THEN
      v_approved_count := v_approved_count + 1;
      IF v_expiry_required
         AND v_expiry IS NOT NULL
         AND v_expiry >= v_today_london
         AND v_expiry <= (v_today_london + v_warn_days)
      THEN
        v_expiring := array_append(v_expiring, v_slug);
      END IF;
      CONTINUE;
    END IF;

    v_pending := array_append(v_pending, v_slug);
  END LOOP;

  IF array_length(v_missing, 1) IS NOT NULL THEN
    v_document_status := 'missing_required';
  ELSIF array_length(v_rejected, 1) IS NOT NULL THEN
    v_document_status := 'rejected_required';
  ELSIF array_length(v_expired, 1) IS NOT NULL THEN
    v_document_status := 'expired_required';
  ELSIF array_length(v_expiring, 1) IS NOT NULL THEN
    v_document_status := 'expiring_soon';
  ELSE
    v_document_status := 'compliant';
  END IF;

  v_approved := (
    v_document_status IN ('compliant', 'expiring_soon')
    AND array_length(v_pending, 1) IS NULL
  );

  IF array_length(v_pending, 1) IS NOT NULL THEN
    v_approved := false;
    IF v_document_status IN ('compliant', 'expiring_soon') THEN
      v_document_status := 'missing_required';
    END IF;
  END IF;

  v_should_open := v_document_status IN (
    'missing_required',
    'rejected_required',
    'expired_required',
    'service_area_not_assigned',
    'rules_not_configured'
  );

  v_compliance_hash := md5(
    p_driver_id::text || '|' ||
    v_service_area_id::text || '|' ||
    v_rule_version || '|' ||
    v_document_status || '|' ||
    COALESCE(array_to_string(v_hash_parts, ';'), '')
  );

  RETURN jsonb_build_object(
    'approved', v_approved,
    'document_status', v_document_status,
    'code', CASE
      WHEN v_approved AND v_document_status = 'compliant' THEN null
      WHEN array_length(v_expiring, 1) IS NOT NULL AND v_approved THEN null
      WHEN v_document_status = 'missing_required' AND array_length(v_pending, 1) IS NOT NULL THEN 'DOCUMENTS_PENDING_REVIEW'
      WHEN v_document_status = 'missing_required' THEN 'DOCUMENTS_MISSING'
      WHEN v_document_status = 'rejected_required' THEN 'DOCUMENTS_REJECTED'
      WHEN v_document_status = 'expired_required' THEN 'DOCUMENTS_EXPIRED'
      ELSE 'DOCUMENTS_PENDING_REVIEW'
    END,
    'message', CASE
      WHEN v_approved AND v_document_status = 'compliant' THEN ''
      WHEN array_length(v_expiring, 1) IS NOT NULL AND v_approved THEN format(
        '%s document(s) expiring soon for %s',
        array_length(v_expiring, 1),
        COALESCE(v_service_area_name, 'assigned service area')
      )
      WHEN array_length(v_rejected, 1) IS NOT NULL THEN format(
        'Rejected documents for %s: %s',
        COALESCE(v_service_area_name, 'assigned service area'),
        array_to_string(v_rejected, ', ')
      )
      WHEN array_length(v_expired, 1) IS NOT NULL THEN format(
        'Expired documents for %s: %s',
        COALESCE(v_service_area_name, 'assigned service area'),
        array_to_string(v_expired, ', ')
      )
      WHEN array_length(v_missing, 1) IS NOT NULL THEN format(
        'Missing documents for %s: %s',
        COALESCE(v_service_area_name, 'assigned service area'),
        array_to_string(v_missing, ', ')
      )
      WHEN array_length(v_pending, 1) IS NOT NULL THEN format(
        'Documents pending review for %s: %s',
        COALESCE(v_service_area_name, 'assigned service area'),
        array_to_string(v_pending, ', ')
      )
      ELSE 'Documents incomplete for assigned service area.'
    END,
    'service_area_id', v_service_area_id,
    'service_area_name', v_service_area_name,
    'required_documents', to_jsonb(v_required_slugs),
    'missing_documents', to_jsonb(v_missing),
    'expired_documents', to_jsonb(v_expired),
    'pending_documents', to_jsonb(v_pending),
    'rejected_documents', to_jsonb(v_rejected),
    'expiring_soon_documents', to_jsonb(COALESCE(v_expiring, ARRAY[]::text[])),
    'compliance_hash', v_compliance_hash,
    'rule_version', v_rule_version,
    'should_open_documents', v_should_open,
    'should_notify', false,
    'current_vehicle_id', v_current_vehicle
  );
END;
$function$;

COMMIT;
