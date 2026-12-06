-- P0 ecosystem reliability / resource efficiency (2026-12-06), §4 backend:
-- remove repeated full document-eligibility evaluation from ordinary
-- location-only presence updates WITHOUT removing authoritative protection.
--
-- Production evidence (7 d): submit_driver_location_sample 373k calls @ 31.7 ms
-- mean / 7.97 s max. Every accepted sample evaluated the FULL
-- assert_driver_presence_online_eligible THREE times:
--   1. trg_sync_driver_online_from_presence on upsert_driver_presence's
--      INSERT … ON CONFLICT (sync_driver_online_from_presence)
--   2. upsert_driver_presence body (v_eligible)
--   3. trg_sync_driver_online_from_presence again on
--      submit_driver_location_sample's location_sequence UPDATE
-- Each full evaluation = drivers row + admin_settings + service_areas +
-- service_area_document_rules ×2 + one documents query per required slug +
-- resolve_current_vehicle_id + vehicles EXISTS + identity gate
-- (get_driver_document_eligibility_internal) — ~15 queries × 3 per sample.
--
-- Correction (single owner, one cheap evaluation per sample):
--   • evaluate_presence_online_eligibility(drivers row, revalidated_on, today)
--     keeps every static gate (approved / active / phone / service area /
--     vehicle-change pending / approved active vehicle / identity gate) and
--     trusts the trigger-maintained drivers.documents_approved flag ONLY when
--     the presence row was fully revalidated on the current London day.
--     Otherwise it runs the full get_driver_document_eligibility_internal and
--     the caller stamps driver_presence.eligibility_revalidated_on.
--     → first sample after London midnight re-runs the full check (document
--       expiry is London-date granular), every later sample that day is cheap.
--   • upsert_driver_presence locks the drivers row FOR NO KEY UPDATE first
--     (same drivers→presence order as driver_request_go_online /
--     driver_request_go_offline / force_driver_offline*), so the eligibility
--     decision and the is_online write use the committed row state — a
--     concurrent intent/approval/documents change commits strictly before or
--     after the whole sample, never in between. FOR NO KEY UPDATE does not
--     block FK inserts referencing drivers.
--   • is_online is written as (decision AND row-state-at-write) — defence in
--     depth on top of the row lock and enforce_online_eligibility.
--   • Transaction-local GUC onecab.presence_sync_owner tells
--     sync_driver_online_from_presence that the calling RPC owns the is_online
--     decision for this driver; the trigger keeps protecting every other
--     driver_presence writer (ack_offer_delivery, touch_driver_offer_realtime_seen,
--     detect_driver_problems, admin tooling, manual SQL).
--   • Cache divergence self-heals: when the daily full check disagrees with
--     drivers.documents_approved the sample calls
--     recalculate_driver_documents_approved_internal (same routine as the
--     documents trigger / daily cron), which also forces the driver offline.
--   • Two eligibility transitions that previously only reached
--     documents_approved via the daily cron now recalculate immediately:
--     current-vehicle changes (vehicles driver_id / operational_status, which
--     move resolve_current_vehicle_id and therefore vehicle-scoped documents)
--     and driver service_area_id reassignment (required document set).
--
-- Eligibility transitions and where they remain immediately enforced:
--   Go Online            driver_request_go_online → full assert (unchanged)
--   Ride accept          accept RPCs → full assert (unchanged)
--   Document upload /    documents trigger update_driver_docs_status →
--   Admin approve/reject   documents_approved + force offline (unchanged)
--   Document expiry      London-midnight: first sample of the day full check
--                        (new) + cron 00:05 / 00:10 (unchanged)
--   Admin approval /     enforce_online_eligibility / tr_driver_status_enforce
--   suspension / status    BEFORE UPDATE drivers (unchanged) + fast path reads
--                        the locked row
--   Vehicle change       vehicle_edit_request_status gate (unchanged) +
--                        vehicles EXISTS (unchanged, still in fast path) +
--                        new vehicles trigger recalculating documents_approved
--   Service area change  new drivers trigger recalculating documents_approved
--   SA document rules    recalc_drivers_on_sa_rule_change (unchanged)
--   Identity gate        get_driver_identity_verification_gate (unchanged,
--                        still evaluated on every sample)
--   Reconnect / stale    expire_stale_drivers (see 20270310171000)
--
-- Backward compatible: no RPC signature changes; older Driver OTA clients
-- call the same functions.
--
-- Rollback: supabase/migrations/rollback/rollback_20270310170000_presence_location_eligibility_fast_path.sql

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Presence-side revalidation stamp (London date of last FULL document check
--    performed by the presence pipeline for this driver).
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.driver_presence
  ADD COLUMN IF NOT EXISTS eligibility_revalidated_on date;

COMMENT ON COLUMN public.driver_presence.eligibility_revalidated_on IS
  'London date on which upsert_driver_presence last ran the FULL document eligibility check for this driver. Same-day samples trust drivers.documents_approved (trigger-maintained).';

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. Cheap evaluator. STABLE; takes the (already locked) drivers row.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.evaluate_presence_online_eligibility(
  p_driver public.drivers,
  p_revalidated_on date,
  p_today date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_doc jsonb;
  v_has_vehicle boolean;
  v_identity jsonb;
  v_full_check boolean := false;
  v_doc_approved_now boolean := NULL;
BEGIN
  IF p_driver.id IS NULL OR p_driver.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'eligible', false, 'code', 'DRIVER_NOT_FOUND',
      'message', 'Driver profile not found.',
      'documents_full_check', false, 'documents_approved_now', NULL
    );
  END IF;

  IF lower(COALESCE(p_driver.approval_status, '')) <> 'approved' THEN
    RETURN jsonb_build_object(
      'eligible', false, 'code', 'DRIVER_NOT_APPROVED',
      'message', 'Driver is not approved.',
      'documents_full_check', false, 'documents_approved_now', NULL
    );
  END IF;

  IF lower(COALESCE(p_driver.driver_status::text, '')) <> 'active' THEN
    RETURN jsonb_build_object(
      'eligible', false, 'code', 'DRIVER_ACCOUNT_DISABLED',
      'message', 'Driver account is disabled.',
      'documents_full_check', false, 'documents_approved_now', NULL
    );
  END IF;

  IF COALESCE(p_driver.phone_verified, false) <> true THEN
    RETURN jsonb_build_object(
      'eligible', false, 'code', 'PHONE_UNVERIFIED',
      'message', 'Phone verification required before going online.',
      'documents_full_check', false, 'documents_approved_now', NULL
    );
  END IF;

  IF p_driver.service_area_id IS NULL THEN
    RETURN jsonb_build_object(
      'eligible', false, 'code', 'DRIVER_SERVICE_AREA_NOT_ASSIGNED',
      'message', 'Assign a service area before going online.',
      'documents_full_check', false, 'documents_approved_now', NULL
    );
  END IF;

  IF COALESCE(p_driver.vehicle_edit_request_status, '') = 'pending' THEN
    RETURN jsonb_build_object(
      'eligible', false, 'code', 'VEHICLE_CHANGE_PENDING',
      'message', 'Vehicle change request is pending admin approval.',
      'documents_full_check', false, 'documents_approved_now', NULL
    );
  END IF;

  -- Documents: trust the trigger-maintained flag only when this driver was
  -- fully revalidated on the current London day; otherwise run the full check.
  IF COALESCE(p_driver.documents_approved, false) = true
     AND p_revalidated_on IS NOT NULL
     AND p_today IS NOT NULL
     AND p_revalidated_on = p_today
  THEN
    v_full_check := false;
  ELSE
    v_full_check := true;
    v_doc := public.get_driver_document_eligibility_internal(p_driver.id);
    v_doc_approved_now := COALESCE((v_doc ->> 'approved')::boolean, false);
    IF v_doc_approved_now <> true THEN
      RETURN jsonb_build_object(
        'eligible', false,
        'code', COALESCE(v_doc ->> 'code', 'DOCUMENTS_NOT_APPROVED'),
        'message', COALESCE(v_doc ->> 'message', 'Documents must be approved before going online.'),
        'documents_full_check', true,
        'documents_approved_now', false
      );
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.vehicles v
    WHERE v.driver_id = p_driver.id
      AND v.is_trip_active = true
      AND v.operational_status = 'active'
      AND lower(COALESCE(v.approval_status, '')) = 'approved'
  ) INTO v_has_vehicle;

  IF NOT v_has_vehicle THEN
    RETURN jsonb_build_object(
      'eligible', false, 'code', 'VEHICLE_NOT_APPROVED',
      'message', 'An approved active vehicle is required before going online.',
      'documents_full_check', v_full_check, 'documents_approved_now', v_doc_approved_now
    );
  END IF;

  v_identity := public.get_driver_identity_verification_gate(p_driver.id);
  IF COALESCE((v_identity ->> 'blocking')::boolean, false) = true THEN
    RETURN jsonb_build_object(
      'eligible', false,
      'code', COALESCE(v_identity ->> 'code', 'IDENTITY_VERIFICATION_REQUIRED'),
      'message', 'Identity verification is required before going online.',
      'identity_status', v_identity ->> 'status',
      'verification_id', v_identity ->> 'verification_id',
      'documents_full_check', v_full_check, 'documents_approved_now', v_doc_approved_now
    );
  END IF;

  RETURN jsonb_build_object(
    'eligible', true, 'code', 'OK', 'message', '',
    'documents_full_check', v_full_check, 'documents_approved_now', v_doc_approved_now
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.evaluate_presence_online_eligibility(public.drivers, date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.evaluate_presence_online_eligibility(public.drivers, date, date) FROM anon;
REVOKE ALL ON FUNCTION public.evaluate_presence_online_eligibility(public.drivers, date, date) FROM authenticated;
REVOKE ALL ON FUNCTION public.evaluate_presence_online_eligibility(public.drivers, date, date) FROM service_role;
-- Internal helper: callable only by the SECURITY DEFINER owner (postgres) — mirrors
-- assert_driver_presence_online_eligible, which has no client EXECUTE either.

COMMENT ON FUNCTION public.evaluate_presence_online_eligibility(public.drivers, date, date) IS
  'Presence-pipeline eligibility: full static gates + vehicle + identity on every call; FULL document check only when drivers.documents_approved is false or the driver was not revalidated on the current London day.';

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. Trigger: skip the duplicate evaluation when the calling RPC owns the
--    is_online decision for this driver in this transaction.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.sync_driver_online_from_presence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_driver public.drivers%ROWTYPE;
  v_eligible jsonb;
  v_should_be_online boolean;
BEGIN
  -- upsert_driver_presence / submit_driver_location_sample already evaluated
  -- eligibility against the row-locked drivers row and write is_online
  -- themselves; evaluating again here was pure duplicate work. Every other
  -- writer of driver_presence still gets the authoritative sync below.
  IF COALESCE(current_setting('onecab.presence_sync_owner', true), '') = NEW.driver_id::text THEN
    RETURN NEW;
  END IF;

  -- Lock order safety: this trigger runs AFTER a driver_presence write, so a
  -- drivers write here is presence → drivers — the reverse of every RPC
  -- (drivers → presence). If another transaction already holds the drivers
  -- row, it is one of those RPCs (Go Online / Go Offline / force offline /
  -- location sample / sweep) and derives is_online itself; waiting here could
  -- only deadlock. Skip — the sweep (≤ 15 s) and the next sample re-derive.
  SELECT * INTO v_driver
  FROM public.drivers
  WHERE id = NEW.driver_id
  FOR NO KEY UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  v_eligible := public.assert_driver_presence_online_eligible(NEW.driver_id);
  v_should_be_online :=
    COALESCE(v_driver.driver_online_intent, false)
    AND COALESCE((v_eligible ->> 'eligible')::boolean, false)
    AND NEW.status IN ('online', 'on_trip', 'paused');

  IF v_driver.is_online IS DISTINCT FROM v_should_be_online THEN
    PERFORM public.allow_driver_availability_write();
    UPDATE public.drivers
    SET is_online = v_should_be_online,
        updated_at = now()
    WHERE id = NEW.driver_id;
  END IF;

  RETURN NEW;
END;
$function$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. upsert_driver_presence — production SSOT body (20261204120000 + live
--    ownership hardening: no admin bypass) with the single-owner evaluation.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.upsert_driver_presence(p_driver_id uuid, p_status text DEFAULT NULL::text, p_lat double precision DEFAULT NULL::double precision, p_lng double precision DEFAULT NULL::double precision, p_heading double precision DEFAULT NULL::double precision, p_speed double precision DEFAULT NULL::double precision, p_app_state text DEFAULT NULL::text, p_platform text DEFAULT NULL::text, p_push_token text DEFAULT NULL::text, p_device_id text DEFAULT NULL::text, p_accuracy double precision DEFAULT NULL::double precision, p_battery_level smallint DEFAULT NULL::smallint, p_socket_connected boolean DEFAULT NULL::boolean, p_unresolved_critical_tracking boolean DEFAULT NULL::boolean, p_network_type text DEFAULT NULL::text, p_offline_reason text DEFAULT NULL::text, p_gps_recorded_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_source text DEFAULT NULL::text)
 RETURNS driver_presence
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_result public.driver_presence;
  v_driver public.drivers%ROWTYPE;
  v_prev public.driver_presence%ROWTYPE;
  v_prev_hb timestamptz;
  v_gap_s integer;
  v_low_accuracy boolean;
  v_active_device text;
  v_effective_online boolean;
  v_eligible jsonb;
  v_eligible_ok boolean;
  v_doc_full_check boolean;
  v_doc_approved_now boolean;
  v_today date;
  v_next_status text;
  v_thresholds jsonb;
  v_now timestamptz := now();
  v_lat double precision := p_lat;
  v_lng double precision := p_lng;
  v_accept_location boolean := false;
  v_location_reject_reason text := NULL;
  v_coordinate_changed boolean := false;
  v_ref_lat double precision;
  v_ref_lng double precision;
  v_move_m double precision;
  v_liveness_has_fresh_location boolean := false;
BEGIN
  IF p_driver_id IS NULL THEN
    RAISE EXCEPTION 'driver_id required';
  END IF;

  -- Row lock FIRST (drivers → driver_presence, the same order as
  -- driver_request_go_online / driver_request_go_offline /
  -- force_driver_offline*). The eligibility decision below and the is_online
  -- write at the end therefore see one committed driver state; a concurrent
  -- Go Offline / Admin rejection / document expiry commits strictly before
  -- (we read the new state) or strictly after (its own trigger/enforcer
  -- re-derives is_online). FOR NO KEY UPDATE: does not block FK inserts.
  SELECT * INTO v_driver FROM public.drivers WHERE id = p_driver_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRIVER_NOT_FOUND';
  END IF;

  -- Ownership: caller must own the driver (or service_role).
  IF auth.role() <> 'service_role'
     AND auth.uid() IS DISTINCT FROM v_driver.user_id
  THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED'
      USING ERRCODE = 'P0001';
  END IF;

  -- Reject legacy intent-changing status transitions via upsert.
  IF p_status = 'offline' AND public.is_explicit_offline_reason(p_offline_reason) THEN
    RAISE EXCEPTION 'USE_DRIVER_REQUEST_GO_OFFLINE: call driver_request_go_offline instead'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_status IN ('online', 'on_trip')
     AND COALESCE(v_driver.driver_online_intent, false) <> true
  THEN
    RAISE EXCEPTION 'USE_DRIVER_REQUEST_GO_ONLINE: call driver_request_go_online instead'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_prev FROM public.driver_presence WHERE driver_id = p_driver_id;
  v_prev_hb := v_prev.last_heartbeat_at;

  -- Heartbeat rate-limit: pure liveness only (no GPS sample).
  -- Genuine location samples (p_gps_recorded_at set) must never be discarded
  -- by this throttle. MK-260921-006: BG delivery historically called
  -- driver_heartbeat_ping then submit_driver_location_sample in the same wake;
  -- native FGS heartbeat can also refresh last_heartbeat_at within <2s of GPS.
  -- Result: PRESENCE_REJECTED + no trip_driver_live_location → Customer freeze.
  IF v_prev_hb IS NOT NULL THEN
    v_gap_s := GREATEST(0, floor(extract(epoch FROM (v_now - v_prev_hb)))::integer);
    IF p_gps_recorded_at IS NULL
       AND v_gap_s < 2
       AND COALESCE(p_status, '') <> 'offline'
    THEN
      IF FOUND THEN
        RETURN v_prev;
      END IF;
    END IF;
  END IF;

  IF p_device_id IS NOT NULL THEN
    SELECT device_id INTO v_active_device
    FROM public.driver_active_devices
    WHERE driver_id = p_driver_id;
    IF v_active_device IS NOT NULL AND v_active_device <> p_device_id THEN
      RAISE EXCEPTION 'STALE_DEVICE: device % is not the active device for driver %',
        p_device_id, p_driver_id
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_low_accuracy := (p_accuracy IS NOT NULL AND p_accuracy > 50);

  v_next_status := COALESCE(
    p_status,
    CASE
      WHEN COALESCE(v_driver.driver_online_intent, false) THEN 'online'
      ELSE 'offline'
    END
  );

  -- ── Location-freshness gate ──────────────────────────────────────────────
  -- Only a genuinely NEW sample may advance
  -- last_location_at / last_gps_sample_at / last_coordinate_change_at /
  -- drivers.current_lat/lng / drivers.last_location_updated_at. A heartbeat
  -- tick that merely republishes the same cached fix must NOT look fresh.
  v_thresholds := public.driver_location_thresholds();

  IF v_lat IS NOT NULL AND v_lng IS NOT NULL THEN
    -- Impossible-coordinate guard (NaN self-inequality check included).
    IF v_lat <> v_lat OR v_lng <> v_lng
       OR abs(v_lat) > 90 OR abs(v_lng) > 180
       OR (v_lat = 0 AND v_lng = 0)
    THEN
      v_lat := NULL;
      v_lng := NULL;
      v_location_reject_reason := 'impossible_coordinates';
    END IF;
  END IF;

  IF v_lat IS NOT NULL AND v_lng IS NOT NULL THEN
    IF p_gps_recorded_at IS NOT NULL THEN
      -- New app builds: caller proves this is a genuine device GPS fix.
      IF p_gps_recorded_at > v_now + make_interval(secs => (v_thresholds->>'future_skew_tolerance_seconds')::int) THEN
        v_location_reject_reason := 'future_timestamp';
      ELSIF p_gps_recorded_at < v_now - make_interval(secs => (v_thresholds->>'gps_sample_max_age_seconds')::int) THEN
        v_location_reject_reason := 'stale_gps_timestamp';
      ELSIF v_prev.last_gps_recorded_at IS NOT NULL
            AND p_gps_recorded_at < v_prev.last_gps_recorded_at - make_interval(secs => (v_thresholds->>'out_of_order_tolerance_seconds')::int)
      THEN
        v_location_reject_reason := 'out_of_order_sample';
      ELSIF v_prev.last_gps_recorded_at IS NOT NULL
            AND v_prev.last_gps_recorded_at = p_gps_recorded_at
            AND v_prev.lat = v_lat AND v_prev.lng = v_lng
      THEN
        v_location_reject_reason := 'duplicate_cached_sample';
      ELSE
        v_accept_location := true;
      END IF;
    ELSE
      -- Legacy callers: no proof of a fresh GPS timestamp is available.
      -- Coordinate-equality heuristic - a real device GPS fix varies at
      -- double precision even when stationary; an EXACT repeat of the
      -- previously stored fix is the confirmed cache-replay bug pattern and
      -- must not advance freshness.
      IF v_prev.lat IS NOT NULL AND v_prev.lng IS NOT NULL
         AND v_prev.lat = v_lat AND v_prev.lng = v_lng
      THEN
        v_location_reject_reason := 'duplicate_cached_sample_no_timestamp';
      ELSE
        v_accept_location := true;
      END IF;
    END IF;
  END IF;

  IF v_accept_location THEN
    v_ref_lat := COALESCE(v_prev.last_significant_move_lat, v_prev.lat);
    v_ref_lng := COALESCE(v_prev.last_significant_move_lng, v_prev.lng);
    IF v_ref_lat IS NULL OR v_ref_lng IS NULL THEN
      v_coordinate_changed := true;
    ELSE
      v_move_m := public.haversine_meters(v_ref_lat, v_ref_lng, v_lat, v_lng);
      v_coordinate_changed := v_move_m >= (v_thresholds->>'movement_threshold_meters')::double precision;
    END IF;
  END IF;

  -- ── Liveness requires fresh coordinates (MK-260928-003) ─────────────────
  -- A call may only advance last_heartbeat_at / drivers.last_seen_at or restore
  -- presence_health='healthy' when it carries an accepted GPS sample, or when
  -- the stored location is itself still fresh (gps_fresh_seconds).
  v_liveness_has_fresh_location :=
    v_accept_location
    OR (
      v_prev.last_location_at IS NOT NULL
      AND v_prev.last_location_at > v_now - make_interval(secs => (v_thresholds->>'gps_fresh_seconds')::int)
    );

  -- ── Single-owner eligibility (P0 2026-12-06 §4) ──────────────────────────
  -- One evaluation per sample, against the row-locked drivers row. Full
  -- document check only on the first sample of each London day (or when the
  -- trigger-maintained flag is false); static / vehicle / identity gates
  -- always.
  -- Without online intent the outcome is is_online=false regardless of
  -- eligibility (intent AND eligible AND status), so no evaluation is spent on
  -- offline drivers' samples at all.
  v_today := public.driver_compliance_today_london();
  IF COALESCE(v_driver.driver_online_intent, false) THEN
    v_eligible := public.evaluate_presence_online_eligibility(
      v_driver,
      v_prev.eligibility_revalidated_on,
      v_today
    );
    v_eligible_ok := COALESCE((v_eligible ->> 'eligible')::boolean, false);
    v_doc_full_check := COALESCE((v_eligible ->> 'documents_full_check')::boolean, false);
    v_doc_approved_now := (v_eligible ->> 'documents_approved_now')::boolean;
  ELSE
    v_eligible := jsonb_build_object('eligible', false, 'code', 'NO_ONLINE_INTENT');
    v_eligible_ok := false;
    v_doc_full_check := false;
    v_doc_approved_now := NULL;
  END IF;

  -- Cache divergence (e.g. expiry crossed London midnight before the 00:05
  -- cron, or a missed recalculation): re-derive the flags through the same
  -- routine the documents trigger / daily cron use. It forces the driver
  -- offline when documents are no longer approved.
  IF v_doc_full_check
     AND v_doc_approved_now IS NOT NULL
     AND v_doc_approved_now IS DISTINCT FROM COALESCE(v_driver.documents_approved, false)
  THEN
    PERFORM public.recalculate_driver_documents_approved_internal(p_driver_id);
    SELECT * INTO v_driver FROM public.drivers WHERE id = p_driver_id;
    IF v_doc_approved_now = false THEN
      v_eligible_ok := false;
    END IF;
  END IF;

  -- This RPC owns the is_online decision for this driver in this transaction;
  -- sync_driver_online_from_presence must not re-evaluate.
  PERFORM set_config('onecab.presence_sync_owner', p_driver_id::text, true);

  INSERT INTO public.driver_presence (
    driver_id, status, last_heartbeat_at,
    lat, lng, heading, speed, last_location_at,
    last_gps_recorded_at, last_gps_sample_at, location_source,
    last_coordinate_change_at, last_significant_move_at,
    last_significant_move_lat, last_significant_move_lng,
    app_state, platform, push_token,
    accuracy_m, battery_level, low_accuracy,
    socket_connected, unresolved_critical_tracking,
    last_socket_pong_at, network_type,
    presence_health, offline_reason, eligibility_revalidated_on, updated_at
  ) VALUES (
    p_driver_id,
    v_next_status,
    CASE WHEN v_liveness_has_fresh_location THEN v_now ELSE 'epoch'::timestamptz END,
    CASE WHEN v_accept_location THEN v_lat ELSE NULL END,
    CASE WHEN v_accept_location THEN v_lng ELSE NULL END,
    p_heading, p_speed,
    CASE WHEN v_accept_location THEN v_now ELSE NULL END,
    CASE WHEN v_accept_location THEN p_gps_recorded_at ELSE NULL END,
    CASE WHEN v_accept_location THEN v_now ELSE NULL END,
    CASE WHEN v_accept_location THEN p_source ELSE NULL END,
    CASE WHEN v_accept_location AND v_coordinate_changed THEN v_now ELSE NULL END,
    CASE WHEN v_accept_location AND v_coordinate_changed THEN v_now ELSE NULL END,
    CASE WHEN v_accept_location AND v_coordinate_changed THEN v_lat ELSE NULL END,
    CASE WHEN v_accept_location AND v_coordinate_changed THEN v_lng ELSE NULL END,
    COALESCE(p_app_state, 'foreground'),
    p_platform,
    p_push_token,
    p_accuracy, p_battery_level, v_low_accuracy,
    p_socket_connected,
    COALESCE(p_unresolved_critical_tracking, false),
    CASE WHEN COALESCE(p_socket_connected, false) THEN v_now ELSE NULL END,
    NULLIF(trim(COALESCE(p_network_type, '')), ''),
    CASE
      WHEN COALESCE(v_driver.driver_online_intent, false)
           AND v_next_status IN ('online', 'on_trip', 'paused')
           AND v_liveness_has_fresh_location
        THEN 'healthy'
      WHEN COALESCE(v_driver.driver_online_intent, false)
           AND v_next_status IN ('online', 'on_trip', 'paused')
        THEN 'degraded'
      ELSE 'offline'
    END,
    CASE
      WHEN public.is_explicit_offline_reason(p_offline_reason) THEN p_offline_reason
      ELSE NULL
    END,
    CASE WHEN v_doc_full_check THEN v_today ELSE NULL END,
    v_now
  )
  ON CONFLICT (driver_id) DO UPDATE SET
    status = CASE
      WHEN p_status IS NOT NULL THEN p_status
      WHEN COALESCE(v_driver.driver_online_intent, false) THEN
        CASE
          WHEN public.driver_presence.status IN ('online', 'on_trip', 'paused')
            THEN public.driver_presence.status
          ELSE 'online'
        END
      ELSE public.driver_presence.status
    END,
    last_heartbeat_at = CASE WHEN v_liveness_has_fresh_location THEN v_now ELSE public.driver_presence.last_heartbeat_at END,
    lat = CASE WHEN v_accept_location THEN v_lat ELSE public.driver_presence.lat END,
    lng = CASE WHEN v_accept_location THEN v_lng ELSE public.driver_presence.lng END,
    -- Gated on v_accept_location (not just "was a value supplied"): a
    -- rejected/duplicate location sample must not leak a new heading/speed/
    -- accuracy reading into driver_presence either — the whole GPS sample
    -- (lat, lng, gps_ts, accuracy, speed, course) is accepted or rejected
    -- as one atomic unit. A pure heartbeat (driver_heartbeat_ping — no
    -- p_heading/p_speed supplied) already no-ops via COALESCE regardless.
    heading = CASE WHEN v_accept_location THEN COALESCE(p_heading, public.driver_presence.heading) ELSE public.driver_presence.heading END,
    speed = CASE WHEN v_accept_location THEN COALESCE(p_speed, public.driver_presence.speed) ELSE public.driver_presence.speed END,
    last_location_at = CASE WHEN v_accept_location THEN v_now ELSE public.driver_presence.last_location_at END,
    last_gps_recorded_at = CASE WHEN v_accept_location THEN p_gps_recorded_at ELSE public.driver_presence.last_gps_recorded_at END,
    last_gps_sample_at = CASE WHEN v_accept_location THEN v_now ELSE public.driver_presence.last_gps_sample_at END,
    location_source = CASE WHEN v_accept_location THEN p_source ELSE public.driver_presence.location_source END,
    last_coordinate_change_at = CASE WHEN v_accept_location AND v_coordinate_changed THEN v_now ELSE public.driver_presence.last_coordinate_change_at END,
    last_significant_move_at = CASE WHEN v_accept_location AND v_coordinate_changed THEN v_now ELSE public.driver_presence.last_significant_move_at END,
    last_significant_move_lat = CASE WHEN v_accept_location AND v_coordinate_changed THEN v_lat ELSE public.driver_presence.last_significant_move_lat END,
    last_significant_move_lng = CASE WHEN v_accept_location AND v_coordinate_changed THEN v_lng ELSE public.driver_presence.last_significant_move_lng END,
    app_state = COALESCE(p_app_state, public.driver_presence.app_state),
    platform = COALESCE(p_platform, public.driver_presence.platform),
    push_token = COALESCE(p_push_token, public.driver_presence.push_token),
    accuracy_m = CASE WHEN v_accept_location THEN COALESCE(p_accuracy, public.driver_presence.accuracy_m) ELSE public.driver_presence.accuracy_m END,
    battery_level = COALESCE(p_battery_level, public.driver_presence.battery_level),
    low_accuracy = CASE WHEN v_accept_location AND p_accuracy IS NOT NULL THEN v_low_accuracy ELSE public.driver_presence.low_accuracy END,
    socket_connected = COALESCE(p_socket_connected, public.driver_presence.socket_connected),
    unresolved_critical_tracking = COALESCE(p_unresolved_critical_tracking, public.driver_presence.unresolved_critical_tracking),
    last_socket_pong_at = CASE
      WHEN COALESCE(p_socket_connected, false) THEN v_now
      ELSE public.driver_presence.last_socket_pong_at
    END,
    network_type = CASE
      WHEN p_network_type IS NOT NULL AND trim(p_network_type) <> '' THEN trim(p_network_type)
      ELSE public.driver_presence.network_type
    END,
    presence_health = CASE
      WHEN COALESCE(v_driver.driver_online_intent, false) AND v_liveness_has_fresh_location THEN 'healthy'
      ELSE COALESCE(public.driver_presence.presence_health, 'offline')
    END,
    offline_reason = CASE
      WHEN public.is_explicit_offline_reason(p_offline_reason) THEN p_offline_reason
      WHEN COALESCE(v_driver.driver_online_intent, false)
           AND NOT public.is_explicit_offline_reason(public.driver_presence.offline_reason)
        THEN NULL
      ELSE public.driver_presence.offline_reason
    END,
    eligibility_revalidated_on = CASE
      WHEN v_doc_full_check THEN v_today
      ELSE public.driver_presence.eligibility_revalidated_on
    END,
    updated_at = v_now
  RETURNING * INTO v_result;

  v_effective_online :=
    COALESCE(v_driver.driver_online_intent, false)
    AND v_eligible_ok
    AND v_result.status IN ('online', 'on_trip', 'paused');

  PERFORM public.allow_driver_availability_write();
  UPDATE public.drivers SET
    -- Decision AND row state at write time (defence in depth on top of the
    -- row lock and enforce_online_eligibility): a sample can never turn an
    -- intent-false / unapproved / inactive / documents-ineligible driver on.
    is_online = (
      v_effective_online
      AND COALESCE(driver_online_intent, false) = true
      AND lower(COALESCE(approval_status, '')) = 'approved'
      AND lower(COALESCE(driver_status::text, '')) = 'active'
      AND COALESCE(documents_approved, false) = true
      AND deleted_at IS NULL
    ),
    current_lat = CASE WHEN v_accept_location THEN v_lat ELSE current_lat END,
    current_lng = CASE WHEN v_accept_location THEN v_lng ELSE current_lng END,
    heading = CASE WHEN v_accept_location THEN COALESCE(p_heading, heading) ELSE heading END,
    speed = CASE WHEN v_accept_location THEN COALESCE(p_speed, speed) ELSE speed END,
    last_location_updated_at = CASE WHEN v_accept_location THEN v_now ELSE last_location_updated_at END,
    last_gps_sample_at = CASE WHEN v_accept_location THEN v_now ELSE last_gps_sample_at END,
    location_source = CASE WHEN v_accept_location THEN p_source ELSE location_source END,
    last_coordinate_change_at = CASE WHEN v_accept_location AND v_coordinate_changed THEN v_now ELSE last_coordinate_change_at END,
    last_seen_at = CASE WHEN v_liveness_has_fresh_location THEN v_now ELSE last_seen_at END,
    updated_at = v_now
  WHERE id = p_driver_id;

  -- Release ownership so any later driver_presence write in this transaction
  -- (other RPCs, triggers) gets the authoritative trigger sync again.
  PERFORM set_config('onecab.presence_sync_owner', '', true);

  RETURN v_result;
END;
$function$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. submit_driver_location_sample — production SSOT body; the only change is
--    that the location_sequence / altitude follow-up UPDATE of driver_presence
--    no longer triggers a third full eligibility evaluation (owner GUC).
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.submit_driver_location_sample(p_driver_id uuid, p_lat double precision, p_lng double precision, p_gps_recorded_at timestamp with time zone, p_accuracy double precision DEFAULT NULL::double precision, p_heading double precision DEFAULT NULL::double precision, p_speed double precision DEFAULT NULL::double precision, p_app_state text DEFAULT NULL::text, p_platform text DEFAULT NULL::text, p_source text DEFAULT NULL::text, p_trip_id uuid DEFAULT NULL::uuid, p_location_sequence bigint DEFAULT NULL::bigint, p_altitude double precision DEFAULT NULL::double precision)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_prev public.driver_presence%ROWTYPE;
  v_result public.driver_presence;
  v_source text := NULLIF(trim(COALESCE(p_source, '')), '');
  v_is_active_trip boolean := false;
  v_is_background boolean := false;
  v_prev_is_foreground boolean := false;
  v_mirror_trip_id uuid := NULL;
  v_trip_mirror_skipped boolean := false;
  v_trip_mirror_reason text := NULL;
  v_caller_driver_id uuid;
  v_presence_updated boolean := false;
  v_trip_mirrored boolean := false;
  v_reason text := 'PRESENCE_ACCEPTED';
  v_online boolean := false;
  v_tdll_rows integer := 0;
BEGIN
  IF p_driver_id IS NULL THEN
    PERFORM public.record_driver_location_publish_diag(
      'rpc', 'DRIVER_ID_REQUIRED', NULL, p_trip_id, p_app_state, p_source,
      p_gps_recorded_at, p_location_sequence, NULL, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, 'driver_id_required',
      '{}'::jsonb
    );
    RAISE EXCEPTION 'driver_id required';
  END IF;
  IF p_gps_recorded_at IS NULL THEN
    PERFORM public.record_driver_location_publish_diag(
      'rpc', 'GPS_RECORDED_AT_REQUIRED', p_driver_id, p_trip_id, p_app_state, p_source,
      NULL, p_location_sequence, NULL, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, 'gps_recorded_at_required',
      '{}'::jsonb
    );
    RAISE EXCEPTION 'gps_recorded_at required';
  END IF;

  IF auth.uid() IS NOT NULL THEN
    v_caller_driver_id := public.current_driver_id();
    IF v_caller_driver_id IS NULL OR v_caller_driver_id IS DISTINCT FROM p_driver_id THEN
      PERFORM public.record_driver_location_publish_diag(
        'rpc', 'DRIVER_ID_MISMATCH', p_driver_id, p_trip_id, p_app_state, p_source,
        p_gps_recorded_at, p_location_sequence, NULL, NULL, true, 'rejected',
        false, p_trip_id IS NOT NULL, false, 'RPC', NULL, 'DRIVER_ID_MISMATCH',
        '{}'::jsonb
      );
      RAISE EXCEPTION 'DRIVER_ID_MISMATCH'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_is_active_trip :=
    v_source IS NOT NULL
    AND lower(v_source) LIKE 'active_trip%';

  IF v_is_active_trip AND p_trip_id IS NULL THEN
    v_is_active_trip := false;
    v_source := CASE
      WHEN lower(COALESCE(p_app_state, '')) IN ('background', 'backgrounded')
        THEN 'background_gps'
      ELSE COALESCE(v_source, 'foreground_gps')
    END;
  END IF;

  IF p_trip_id IS NOT NULL THEN
    IF public.driver_is_assigned_to_live_trip(p_driver_id, p_trip_id) THEN
      v_mirror_trip_id := p_trip_id;
    ELSE
      v_trip_mirror_skipped := true;
      -- Distinguish missing live vs mismatch using canonical helpers.
      IF NOT EXISTS (
        SELECT 1 FROM public.trips t
        WHERE t.id = p_trip_id
          AND public.trip_status_is_live_trackable(t.status)
      ) THEN
        v_trip_mirror_reason := 'TRIP_NOT_LIVE';
      ELSE
        v_trip_mirror_reason := 'TRIP_DRIVER_MISMATCH';
      END IF;
      RAISE LOG
        'submit_driver_location_sample: trip mirror skipped (%) driver=% trip=%',
        v_trip_mirror_reason,
        p_driver_id,
        p_trip_id;
    END IF;
  ELSE
    v_trip_mirror_reason := 'TRIP_ID_MISSING';
  END IF;

  SELECT * INTO v_prev FROM public.driver_presence WHERE driver_id = p_driver_id;
  -- online_intent column stores drivers.driver_online_intent (not presence status).
  SELECT COALESCE(d.driver_online_intent, false)
    INTO v_online
  FROM public.drivers d
  WHERE d.id = p_driver_id;
  IF NOT FOUND THEN
    v_online := false;
  END IF;

  IF p_location_sequence IS NOT NULL
     AND v_prev.location_sequence IS NOT NULL
     AND p_location_sequence < v_prev.location_sequence
  THEN
    v_reason := 'OUT_OF_ORDER_SAMPLE';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object('trip_mirror_reason', v_trip_mirror_reason)
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  IF p_location_sequence IS NOT NULL
     AND v_prev.location_sequence IS NOT NULL
     AND p_location_sequence = v_prev.location_sequence
     AND v_prev.last_gps_recorded_at IS NOT NULL
     AND v_prev.last_gps_recorded_at = p_gps_recorded_at
  THEN
    v_reason := 'STALE_SAMPLE';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object('trip_mirror_reason', v_trip_mirror_reason, 'duplicate', true)
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  IF v_prev.last_gps_recorded_at IS NOT NULL
     AND p_gps_recorded_at < v_prev.last_gps_recorded_at
     AND (
       p_location_sequence IS NULL
       OR v_prev.location_sequence IS NULL
       OR p_location_sequence <= v_prev.location_sequence
     )
  THEN
    v_reason := 'STALE_SAMPLE';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object('trip_mirror_reason', v_trip_mirror_reason)
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  v_is_background :=
    lower(COALESCE(p_app_state, '')) IN ('background', 'backgrounded')
    OR (v_source IS NOT NULL AND lower(v_source) LIKE '%background%');

  v_prev_is_foreground :=
    lower(COALESCE(v_prev.app_state, '')) IN ('foreground', 'active')
    OR lower(COALESCE(v_prev.location_source, '')) LIKE '%foreground%';

  IF v_is_background
     AND v_prev_is_foreground
     AND v_prev.last_gps_recorded_at IS NOT NULL
     AND p_gps_recorded_at <= v_prev.last_gps_recorded_at
  THEN
    v_reason := 'PRESENCE_REJECTED';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, true, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object(
        'reject', 'bg_not_newer_than_fg',
        'trip_mirror_reason', v_trip_mirror_reason
      )
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  v_result := public.upsert_driver_presence(
    p_driver_id => p_driver_id,
    p_lat => p_lat,
    p_lng => p_lng,
    p_heading => p_heading,
    p_speed => p_speed,
    p_app_state => p_app_state,
    p_platform => p_platform,
    p_accuracy => p_accuracy,
    p_gps_recorded_at => p_gps_recorded_at,
    p_source => COALESCE(v_source, p_source)
  );

  IF v_result.last_gps_recorded_at IS NOT DISTINCT FROM p_gps_recorded_at THEN
    v_presence_updated := true;

    -- upsert_driver_presence has just decided is_online for this driver on the
    -- row-locked drivers row; the sequence/altitude follow-up must not trigger
    -- a further full eligibility evaluation.
    PERFORM set_config('onecab.presence_sync_owner', p_driver_id::text, true);
    UPDATE public.driver_presence
    SET
      location_sequence = COALESCE(p_location_sequence, location_sequence),
      altitude_m = COALESCE(p_altitude, altitude_m),
      updated_at = now()
    WHERE driver_id = p_driver_id;
    PERFORM set_config('onecab.presence_sync_owner', '', true);

    UPDATE public.drivers
    SET location_sequence = COALESCE(p_location_sequence, location_sequence)
    WHERE id = p_driver_id;

    SELECT * INTO v_result FROM public.driver_presence WHERE driver_id = p_driver_id;

    IF v_mirror_trip_id IS NOT NULL THEN
      INSERT INTO public.trip_driver_live_location AS tdll (
        trip_id,
        driver_id,
        latitude,
        longitude,
        gps_recorded_at,
        server_received_at,
        accuracy_m,
        speed,
        heading,
        altitude_m,
        location_sequence,
        updated_at
      ) VALUES (
        v_mirror_trip_id,
        p_driver_id,
        p_lat,
        p_lng,
        p_gps_recorded_at,
        now(),
        p_accuracy,
        p_speed,
        p_heading,
        p_altitude,
        p_location_sequence,
        now()
      )
      ON CONFLICT (trip_id) DO UPDATE SET
        driver_id = EXCLUDED.driver_id,
        latitude = EXCLUDED.latitude,
        longitude = EXCLUDED.longitude,
        gps_recorded_at = EXCLUDED.gps_recorded_at,
        server_received_at = EXCLUDED.server_received_at,
        accuracy_m = COALESCE(EXCLUDED.accuracy_m, tdll.accuracy_m),
        speed = COALESCE(EXCLUDED.speed, tdll.speed),
        heading = COALESCE(EXCLUDED.heading, tdll.heading),
        altitude_m = COALESCE(EXCLUDED.altitude_m, tdll.altitude_m),
        location_sequence = COALESCE(EXCLUDED.location_sequence, tdll.location_sequence),
        updated_at = now()
      WHERE
        EXCLUDED.gps_recorded_at >= tdll.gps_recorded_at
        AND (
          EXCLUDED.location_sequence IS NULL
          OR tdll.location_sequence IS NULL
          OR EXCLUDED.location_sequence >= tdll.location_sequence
        );
      GET DIAGNOSTICS v_tdll_rows = ROW_COUNT;
      IF v_tdll_rows > 0 THEN
        v_trip_mirrored := true;
        v_reason := 'TRIP_MIRRORED';
        v_trip_mirror_reason := 'TRIP_MIRRORED';
      ELSE
        v_trip_mirrored := false;
        v_reason := 'TRIP_MIRROR_STALE_SKIPPED';
        v_trip_mirror_reason := 'TRIP_MIRROR_STALE_SKIPPED';
        v_trip_mirror_skipped := true;
      END IF;
    ELSIF p_trip_id IS NULL THEN
      v_reason := 'NO_ACTIVE_TRIP';
      v_trip_mirror_reason := COALESCE(v_trip_mirror_reason, 'NO_ACTIVE_TRIP');
    ELSE
      -- Presence advanced; mirror skipped for explicit reason.
      v_reason := COALESCE(v_trip_mirror_reason, 'TRIP_MIRROR_SKIPPED');
    END IF;
  ELSE
    v_reason := 'PRESENCE_REJECTED';
  END IF;

  PERFORM public.record_driver_location_publish_diag(
    'rpc',
    v_reason,
    p_driver_id,
    p_trip_id,
    p_app_state,
    COALESCE(v_source, p_source),
    p_gps_recorded_at,
    p_location_sequence,
    v_online,
    v_is_background,
    true,
    CASE WHEN v_presence_updated THEN 'accepted' ELSE 'rejected' END,
    v_presence_updated,
    p_trip_id IS NOT NULL,
    v_trip_mirrored,
    'RPC',
    NULL,
    NULL,
    jsonb_build_object(
      'trip_mirror_reason', v_trip_mirror_reason,
      'trip_mirror_skipped', v_trip_mirror_skipped
    )
  );

  RETURN jsonb_build_object(
    'trip_mirrored', v_trip_mirrored,
    'trip_mirror_skipped', v_trip_mirror_skipped,
    'trip_id_requested', p_trip_id,
    'presence_updated', v_presence_updated,
    'reason_code', v_reason,
    'trip_mirror_reason', v_trip_mirror_reason,
    'presence', to_jsonb(v_result)
  );
END;
$function$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. Close the two cache-maintenance gaps so the trusted flag is kept current
--    by EVERY eligibility transition, not only documents / SA rules / cron.
-- ─────────────────────────────────────────────────────────────────────────────

-- 6a. Current-vehicle changes move resolve_current_vehicle_id → vehicle-scoped
--     documents may now be missing / belong to another vehicle.
CREATE OR REPLACE FUNCTION public.trg_vehicles_recalc_driver_documents_approved()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_old_driver uuid := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN OLD.driver_id ELSE NULL END;
  v_new_driver uuid := CASE WHEN TG_OP IN ('UPDATE', 'INSERT') THEN NEW.driver_id ELSE NULL END;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.driver_id IS NOT DISTINCT FROM NEW.driver_id
     AND COALESCE(OLD.operational_status, 'active') IS NOT DISTINCT FROM COALESCE(NEW.operational_status, 'active')
  THEN
    RETURN NEW;
  END IF;

  IF v_old_driver IS NOT NULL THEN
    PERFORM public.recalculate_driver_documents_approved_internal(v_old_driver);
  END IF;
  IF v_new_driver IS NOT NULL AND v_new_driver IS DISTINCT FROM v_old_driver THEN
    PERFORM public.recalculate_driver_documents_approved_internal(v_new_driver);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

REVOKE ALL ON FUNCTION public.trg_vehicles_recalc_driver_documents_approved() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_vehicles_recalc_driver_documents_approved ON public.vehicles;
CREATE TRIGGER trg_vehicles_recalc_driver_documents_approved
  AFTER INSERT OR DELETE OR UPDATE OF driver_id, operational_status
  ON public.vehicles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_vehicles_recalc_driver_documents_approved();

-- 6b. Service-area reassignment changes the required document set.
CREATE OR REPLACE FUNCTION public.trg_drivers_recalc_documents_on_service_area_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF OLD.service_area_id IS DISTINCT FROM NEW.service_area_id THEN
    PERFORM public.recalculate_driver_documents_approved_internal(NEW.id);
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.trg_drivers_recalc_documents_on_service_area_change() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_drivers_recalc_documents_on_service_area_change ON public.drivers;
CREATE TRIGGER trg_drivers_recalc_documents_on_service_area_change
  AFTER UPDATE OF service_area_id ON public.drivers
  FOR EACH ROW
  WHEN (OLD.service_area_id IS DISTINCT FROM NEW.service_area_id)
  EXECUTE FUNCTION public.trg_drivers_recalc_documents_on_service_area_change();

COMMIT;
