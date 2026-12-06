-- Rollback for 20270310171000_expire_stale_drivers_single_pass.sql
-- Restores the production definitions captured 2026-12-06 (pg_get_functiondef)
-- of expire_stale_drivers and expire_stale_drivers_has_work; drops
-- presence_sweep_action. NOTE: the restored has_work predicate contains the
-- permanent-true socket_connected branch documented in the forward migration.

BEGIN;

CREATE OR REPLACE FUNCTION public.expire_stale_drivers(p_ttl_seconds integer DEFAULT 60)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_repaired integer := 0;
  v_repaired_online integer := 0;
  v_degraded integer := 0;
  v_offline integer := 0;
  v_unavailable integer := 0;
  v_ineligible integer := 0;
  v_ttl_s integer := GREATEST(p_ttl_seconds, 45);
BEGIN
  PERFORM public.allow_driver_availability_write();

  -- 1a) REPAIR presence: intent=true + eligible + fresh HB → healthy/online
  UPDATE public.driver_presence dp
  SET status = 'online',
      presence_health = 'healthy',
      offline_reason = CASE
        WHEN public.is_explicit_offline_reason(dp.offline_reason) THEN dp.offline_reason
        ELSE NULL
      END,
      updated_at = now()
  FROM public.drivers d
  WHERE d.id = dp.driver_id
    AND COALESCE(d.driver_online_intent, false) = true
    AND COALESCE((public.assert_driver_presence_online_eligible(d.id) ->> 'eligible')::boolean, false) = true
    AND NOT public.is_explicit_offline_reason(dp.offline_reason)
    AND dp.last_heartbeat_at IS NOT NULL
    AND dp.last_heartbeat_at > now() - make_interval(secs => v_ttl_s)
    AND (
      dp.status IS DISTINCT FROM 'online'
      OR (dp.offline_reason IS NOT NULL AND NOT public.is_explicit_offline_reason(dp.offline_reason))
      OR dp.presence_health IS DISTINCT FROM 'healthy'
    );
  GET DIAGNOSTICS v_repaired = ROW_COUNT;

  -- 1b) REPAIR effective online: same gate → is_online=true (no Go Online required)
  UPDATE public.drivers d
  SET is_online = true,
      updated_at = now()
  FROM public.driver_presence dp
  WHERE d.id = dp.driver_id
    AND COALESCE(d.driver_online_intent, false) = true
    AND COALESCE((public.assert_driver_presence_online_eligible(d.id) ->> 'eligible')::boolean, false) = true
    AND NOT public.is_explicit_offline_reason(dp.offline_reason)
    AND dp.last_heartbeat_at IS NOT NULL
    AND dp.last_heartbeat_at > now() - make_interval(secs => v_ttl_s)
    AND dp.status IN ('online', 'on_trip', 'paused')
    AND d.is_online IS DISTINCT FROM true;
  GET DIAGNOSTICS v_repaired_online = ROW_COUNT;

  -- 2) STALE presence: intent=true, HB past TTL → degraded health (not manual offline)
  UPDATE public.driver_presence dp
  SET presence_health = 'degraded',
      updated_at = now()
  FROM public.drivers d
  WHERE d.id = dp.driver_id
    AND COALESCE(d.driver_online_intent, false) = true
    AND dp.last_heartbeat_at IS NOT NULL
    AND dp.last_heartbeat_at <= now() - make_interval(secs => v_ttl_s)
    AND NOT public.is_explicit_offline_reason(dp.offline_reason)
    AND dp.presence_health IS DISTINCT FROM 'degraded';
  GET DIAGNOSTICS v_degraded = ROW_COUNT;

  -- 3) STALE effective availability: is_online=false, KEEP intent / trips
  -- Audit trigger records reason presence_unavailable (not manual_go_offline).
  UPDATE public.drivers d
  SET is_online = false,
      updated_at = now()
  FROM public.driver_presence dp
  WHERE d.id = dp.driver_id
    AND COALESCE(d.driver_online_intent, false) = true
    AND dp.last_heartbeat_at IS NOT NULL
    AND dp.last_heartbeat_at <= now() - make_interval(secs => v_ttl_s)
    AND d.is_online IS DISTINCT FROM false;
  GET DIAGNOSTICS v_unavailable = ROW_COUNT;
  -- Does NOT write: driver_online_intent, current_trip_id, online_since,
  -- offline_reason=manual_go_offline, stacked trips, auth session.

  -- 4) Intent=true but account/compliance ineligible → effective offline, KEEP intent
  UPDATE public.drivers d
  SET is_online = false,
      updated_at = now()
  WHERE COALESCE(d.driver_online_intent, false) = true
    AND COALESCE((public.assert_driver_presence_online_eligible(d.id) ->> 'eligible')::boolean, false) = false
    AND d.is_online IS DISTINCT FROM false;
  GET DIAGNOSTICS v_ineligible = ROW_COUNT;

  UPDATE public.driver_presence dp
  SET presence_health = 'degraded',
      updated_at = now()
  FROM public.drivers d
  WHERE d.id = dp.driver_id
    AND COALESCE(d.driver_online_intent, false) = true
    AND COALESCE((public.assert_driver_presence_online_eligible(d.id) ->> 'eligible')::boolean, false) = false
    AND NOT public.is_explicit_offline_reason(dp.offline_reason)
    AND dp.presence_health IS DISTINCT FROM 'degraded'
    AND dp.presence_health IS DISTINCT FROM 'offline';

  -- 5) Explicit offline intent=false → presence offline + is_online false
  UPDATE public.driver_presence dp
  SET status = 'offline',
      presence_health = 'offline',
      offline_reason = COALESCE(NULLIF(trim(dp.offline_reason), ''), 'manual_go_offline'),
      last_offline_at = COALESCE(dp.last_offline_at, now()),
      updated_at = now()
  FROM public.drivers d
  WHERE d.id = dp.driver_id
    AND COALESCE(d.driver_online_intent, false) = false
    AND (
      dp.status IS DISTINCT FROM 'offline'
      OR dp.presence_health IS DISTINCT FROM 'offline'
    );
  GET DIAGNOSTICS v_offline = ROW_COUNT;

  UPDATE public.drivers d
  SET is_online = false,
      updated_at = now()
  WHERE COALESCE(d.driver_online_intent, false) = false
    AND d.is_online IS DISTINCT FROM false;

  IF v_repaired > 0 OR v_repaired_online > 0 OR v_degraded > 0
     OR v_offline > 0 OR v_unavailable > 0 OR v_ineligible > 0 THEN
    RAISE LOG '[expire_stale_drivers] repaired=% repaired_online=% degraded=% stale_unavailable=% offline=% ineligible=% ttl_s=%',
      v_repaired, v_repaired_online, v_degraded, v_unavailable, v_offline, v_ineligible, v_ttl_s;
  END IF;

  RETURN v_offline + v_unavailable + v_ineligible;
END;
$function$;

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
    WHERE d.current_trip_id IS NULL
      AND (
        (
          public.is_explicit_offline_reason(dp.offline_reason)
          AND (
            d.is_online IS DISTINCT FROM FALSE
            OR d.driver_online_intent IS DISTINCT FROM FALSE
            OR dp.status IS DISTINCT FROM 'offline'
            OR dp.presence_health IS DISTINCT FROM 'offline'
            OR dp.socket_connected IS DISTINCT FROM FALSE
            OR dp.last_offline_at IS NULL
          )
        )
        OR (
          COALESCE(d.driver_online_intent, FALSE) = TRUE
          AND NOT public.is_explicit_offline_reason(dp.offline_reason)
          AND dp.last_heartbeat_at IS NOT NULL
          AND dp.last_heartbeat_at > now() - make_interval(secs => GREATEST(p_ttl_seconds, 45))
          AND (
            dp.status IS DISTINCT FROM 'online'
            OR dp.offline_reason IS NOT NULL
            OR dp.presence_health IS DISTINCT FROM 'healthy'
          )
        )
        OR (
          COALESCE(d.driver_online_intent, FALSE) = TRUE
          AND NOT public.is_explicit_offline_reason(dp.offline_reason)
          AND dp.last_heartbeat_at IS NOT NULL
          AND dp.last_heartbeat_at <= now() - make_interval(secs => GREATEST(p_ttl_seconds, 45))
          AND (
            dp.presence_health IS DISTINCT FROM 'degraded'
            OR d.is_online IS DISTINCT FROM FALSE
          )
        )
        OR (
          (
            COALESCE(d.driver_online_intent, FALSE) = FALSE
            OR public.is_explicit_offline_reason(dp.offline_reason)
          )
          AND (
            dp.status IS DISTINCT FROM 'offline'
            OR dp.presence_health IS DISTINCT FROM 'offline'
            OR d.is_online IS DISTINCT FROM FALSE
          )
        )
      )
    LIMIT 1
  );
$function$;

DROP FUNCTION IF EXISTS public.presence_sweep_action(public.drivers, public.driver_presence, integer);

COMMIT;
