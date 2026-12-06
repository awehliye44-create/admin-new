-- P0 ecosystem reliability / resource efficiency (2026-12-06), §5 backend:
-- expire_stale_drivers lock contention + permanent empty-run workload.
--
-- Production evidence (7 d): expire_stale_drivers_guarded 40.7k calls @ 45.6 ms
-- mean, 4.6 s max — i.e. the FULL five-statement sweep ran on practically
-- every 15 s cron tick although nothing changed. Root cause (prod catalog +
-- data, 2026-12-06): expire_stale_drivers_has_work branch 1 is
--   is_explicit_offline_reason(dp.offline_reason) AND (… OR dp.socket_connected
--   IS DISTINCT FROM FALSE OR dp.last_offline_at IS NULL)
-- but the sweep never writes socket_connected (and only writes last_offline_at
-- when status/health are not yet offline). Five long-offline drivers
-- (MK0008/12/13/15/16, manual_go_offline / session_signed_out, socket_connected
-- = true) therefore satisfied has_work permanently → every tick executed four
-- UPDATE statements that evaluate assert_driver_presence_online_eligible
-- (~15 queries) per row inside their WHERE clauses, took row locks on
-- driver_presence BEFORE drivers (the reverse of driver_request_go_online /
-- driver_request_go_offline / force_driver_offline* and, since 20270310170000,
-- upsert_driver_presence), and competed with ~1 Hz location samples.
--
-- Correction (safest evidence-supported):
--   • One shared, side-effect-free decision function
--     presence_sweep_action(drivers, driver_presence, ttl) → 'offline' |
--     'repair' | 'stale' | NULL. has_work and the sweep use the SAME predicate,
--     so has_work is true only when the sweep will actually change a row and
--     becomes false once it has (no permanent empty runs).
--   • Singleton: pg_try_advisory_xact_lock — a slow run is never stacked by the
--     next 15 s tick (returns 0, next tick retries).
--   • Candidate rows are locked drivers-first (FOR NO KEY UPDATE OF d SKIP
--     LOCKED): rows currently owned by a live sample / Go Online / Go Offline
--     are skipped and re-examined on the next tick (≤ 15 s), never waited on,
--     never overwritten with older state. Then presence → drivers per row,
--     the same lock order as every RPC writer.
--   • Eligibility is evaluated only for 'repair' candidates (intent true,
--     heartbeat fresh, presence not yet healthy/online) through
--     evaluate_presence_online_eligibility (cheap path; full document check at
--     most once per London day, stamped on driver_presence), never for every
--     online driver on every tick. Per-sample enforcement (20270310170000)
--     remains the primary eligibility path (≤ one publish interval).
--   • Stale deadlines preserved: GREATEST(ttl, 45) s heartbeat → presence
--     degraded + is_online=false, intent / trips / online_since untouched.
--   • The sweep owns the is_online decision for the rows it touches
--     (onecab.presence_sync_owner), so trg_sync_driver_online_from_presence
--     does not re-run the full assert for each touched row.
--
-- Rollback: supabase/migrations/rollback/rollback_20270310171000_expire_stale_drivers_single_pass.sql
-- (restores the production definitions captured 2026-12-06).

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Shared decision (no side effects). NULL = nothing to do for this row.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.presence_sweep_action(
  d public.drivers,
  dp public.driver_presence,
  p_ttl_seconds integer
)
RETURNS text
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  WITH f AS (
    SELECT
      COALESCE(d.driver_online_intent, false) AS intent,
      public.is_explicit_offline_reason(dp.offline_reason) AS explicit_off,
      dp.last_heartbeat_at IS NOT NULL
        AND dp.last_heartbeat_at > now() - make_interval(secs => GREATEST(p_ttl_seconds, 45)) AS hb_fresh,
      dp.last_heartbeat_at IS NOT NULL
        AND dp.last_heartbeat_at <= now() - make_interval(secs => GREATEST(p_ttl_seconds, 45)) AS hb_stale
  )
  SELECT CASE
    -- Explicit offline / no intent: presence + effective availability offline.
    WHEN (NOT f.intent OR f.explicit_off)
         AND (
           dp.status IS DISTINCT FROM 'offline'
           OR dp.presence_health IS DISTINCT FROM 'offline'
           OR d.is_online IS DISTINCT FROM false
         )
      THEN 'offline'
    -- Intent + fresh heartbeat but presence/effective state not yet repaired.
    -- (degraded + is_online=false is the sweep's own "ineligible" outcome; the
    -- next accepted sample re-evaluates it — not re-polled every tick.)
    WHEN f.intent AND NOT f.explicit_off AND f.hb_fresh
         AND NOT (dp.presence_health = 'degraded' AND d.is_online = false)
         AND (
           dp.status IS DISTINCT FROM 'online'
           OR dp.offline_reason IS NOT NULL
           OR dp.presence_health IS DISTINCT FROM 'healthy'
           OR d.is_online IS DISTINCT FROM true
         )
      THEN 'repair'
    -- Intent but heartbeat past the TTL: degraded + effective offline, keep intent.
    WHEN f.intent AND NOT f.explicit_off AND f.hb_stale
         AND (
           dp.presence_health IS DISTINCT FROM 'degraded'
           OR d.is_online IS DISTINCT FROM false
         )
      THEN 'stale'
    ELSE NULL
  END
  FROM f;
$function$;

REVOKE ALL ON FUNCTION public.presence_sweep_action(public.drivers, public.driver_presence, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.presence_sweep_action(public.drivers, public.driver_presence, integer) FROM anon;
REVOKE ALL ON FUNCTION public.presence_sweep_action(public.drivers, public.driver_presence, integer) FROM authenticated;
REVOKE ALL ON FUNCTION public.presence_sweep_action(public.drivers, public.driver_presence, integer) FROM service_role;

COMMENT ON FUNCTION public.presence_sweep_action(public.drivers, public.driver_presence, integer) IS
  'Single predicate shared by expire_stale_drivers_has_work and expire_stale_drivers: offline | repair | stale | NULL (no change needed).';

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. has_work mirrors the sweep exactly.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.expire_stale_drivers_has_work(p_ttl_seconds integer DEFAULT 60)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.drivers d
    JOIN public.driver_presence dp ON dp.driver_id = d.id
    WHERE d.deleted_at IS NULL
      AND public.presence_sweep_action(d, dp, p_ttl_seconds) IS NOT NULL
    LIMIT 1
  );
$function$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. The sweep: singleton, drivers-first SKIP LOCKED, per-row presence→drivers.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.expire_stale_drivers(p_ttl_seconds integer DEFAULT 60)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_ttl_s integer := GREATEST(p_ttl_seconds, 45);
  v_today date;
  v_now timestamptz := now();
  r record;
  v_eligible jsonb;
  v_eligible_ok boolean;
  v_doc_full_check boolean;
  v_repaired integer := 0;
  v_repaired_online integer := 0;
  v_ineligible integer := 0;
  v_degraded integer := 0;
  v_unavailable integer := 0;
  v_offline integer := 0;
  v_skipped integer := 0;
  v_rows integer;
BEGIN
  -- Singleton: never stack a slow run on the next cron tick.
  IF NOT pg_try_advisory_xact_lock(hashtext('public.expire_stale_drivers')) THEN
    RAISE LOG '[expire_stale_drivers] skipped: another sweep is running';
    RETURN 0;
  END IF;

  PERFORM public.allow_driver_availability_write();
  v_today := public.driver_compliance_today_london();

  FOR r IN
    SELECT d.id AS driver_id,
           d AS drv,
           dp AS prs,
           public.presence_sweep_action(d, dp, v_ttl_s) AS action
    FROM public.drivers d
    JOIN public.driver_presence dp ON dp.driver_id = d.id
    WHERE d.deleted_at IS NULL
      AND public.presence_sweep_action(d, dp, v_ttl_s) IS NOT NULL
    ORDER BY d.id
    FOR NO KEY UPDATE OF d SKIP LOCKED
  LOOP
    -- This sweep owns the is_online decision for this row.
    PERFORM set_config('onecab.presence_sync_owner', r.driver_id::text, true);

    IF r.action = 'offline' THEN
      UPDATE public.driver_presence dp
      SET status = 'offline',
          presence_health = 'offline',
          offline_reason = COALESCE(NULLIF(trim(dp.offline_reason), ''), 'manual_go_offline'),
          last_offline_at = COALESCE(dp.last_offline_at, v_now),
          updated_at = v_now
      WHERE dp.driver_id = r.driver_id
        AND (dp.status IS DISTINCT FROM 'offline' OR dp.presence_health IS DISTINCT FROM 'offline');
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_offline := v_offline + v_rows;

      UPDATE public.drivers d
      SET is_online = false, updated_at = v_now
      WHERE d.id = r.driver_id AND d.is_online IS DISTINCT FROM false;

    ELSIF r.action = 'repair' THEN
      v_eligible := public.evaluate_presence_online_eligibility(
        r.drv, (r.prs).eligibility_revalidated_on, v_today
      );
      v_eligible_ok := COALESCE((v_eligible ->> 'eligible')::boolean, false);
      v_doc_full_check := COALESCE((v_eligible ->> 'documents_full_check')::boolean, false);

      IF v_eligible_ok THEN
        -- 1a) REPAIR presence: intent=true + eligible + fresh HB → healthy/online
        UPDATE public.driver_presence dp
        SET status = 'online',
            presence_health = 'healthy',
            offline_reason = CASE
              WHEN public.is_explicit_offline_reason(dp.offline_reason) THEN dp.offline_reason
              ELSE NULL
            END,
            eligibility_revalidated_on = CASE WHEN v_doc_full_check THEN v_today ELSE dp.eligibility_revalidated_on END,
            updated_at = v_now
        WHERE dp.driver_id = r.driver_id
          AND (
            dp.status IS DISTINCT FROM 'online'
            OR dp.offline_reason IS NOT NULL
            OR dp.presence_health IS DISTINCT FROM 'healthy'
            OR (v_doc_full_check AND dp.eligibility_revalidated_on IS DISTINCT FROM v_today)
          );
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_repaired := v_repaired + v_rows;

        -- 1b) REPAIR effective online (no Go Online required)
        UPDATE public.drivers d
        SET is_online = (
              COALESCE(d.driver_online_intent, false) = true
              AND lower(COALESCE(d.approval_status, '')) = 'approved'
              AND lower(COALESCE(d.driver_status::text, '')) = 'active'
              AND COALESCE(d.documents_approved, false) = true
              AND d.deleted_at IS NULL
            ),
            updated_at = v_now
        WHERE d.id = r.driver_id AND d.is_online IS DISTINCT FROM true;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_repaired_online := v_repaired_online + v_rows;
      ELSE
        -- 4) Intent=true but account/compliance ineligible → effective offline, KEEP intent
        UPDATE public.drivers d
        SET is_online = false, updated_at = v_now
        WHERE d.id = r.driver_id AND d.is_online IS DISTINCT FROM false;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_ineligible := v_ineligible + v_rows;

        UPDATE public.driver_presence dp
        SET presence_health = 'degraded',
            eligibility_revalidated_on = CASE WHEN v_doc_full_check THEN v_today ELSE dp.eligibility_revalidated_on END,
            updated_at = v_now
        WHERE dp.driver_id = r.driver_id
          AND NOT public.is_explicit_offline_reason(dp.offline_reason)
          AND dp.presence_health IS DISTINCT FROM 'degraded'
          AND dp.presence_health IS DISTINCT FROM 'offline';
      END IF;

    ELSIF r.action = 'stale' THEN
      -- 2) STALE presence: intent=true, HB past TTL → degraded (not manual offline)
      UPDATE public.driver_presence dp
      SET presence_health = 'degraded', updated_at = v_now
      WHERE dp.driver_id = r.driver_id
        AND dp.presence_health IS DISTINCT FROM 'degraded';
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_degraded := v_degraded + v_rows;

      -- 3) STALE effective availability: is_online=false, KEEP intent / trips.
      --    Audit trigger records reason presence_unavailable (not manual_go_offline).
      UPDATE public.drivers d
      SET is_online = false, updated_at = v_now
      WHERE d.id = r.driver_id AND d.is_online IS DISTINCT FROM false;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_unavailable := v_unavailable + v_rows;
      -- Does NOT write: driver_online_intent, current_trip_id, online_since,
      -- offline_reason=manual_go_offline, stacked trips, auth session.
    END IF;

    PERFORM set_config('onecab.presence_sync_owner', '', true);
  END LOOP;

  -- Rows held by a concurrent writer were skipped (SKIP LOCKED); they are
  -- re-examined on the next tick. Count them for the log only.
  SELECT count(*) INTO v_skipped
  FROM public.drivers d
  JOIN public.driver_presence dp ON dp.driver_id = d.id
  WHERE d.deleted_at IS NULL
    AND public.presence_sweep_action(d, dp, v_ttl_s) IS NOT NULL
    AND public.presence_sweep_action(d, dp, v_ttl_s) <> 'repair';

  IF v_repaired > 0 OR v_repaired_online > 0 OR v_degraded > 0
     OR v_offline > 0 OR v_unavailable > 0 OR v_ineligible > 0 OR v_skipped > 0 THEN
    RAISE LOG '[expire_stale_drivers] repaired=% repaired_online=% degraded=% stale_unavailable=% offline=% ineligible=% deferred=% ttl_s=%',
      v_repaired, v_repaired_online, v_degraded, v_unavailable, v_offline, v_ineligible, v_skipped, v_ttl_s;
  END IF;

  RETURN v_offline + v_unavailable + v_ineligible;
END;
$function$;

COMMIT;
