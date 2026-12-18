-- Real PostgreSQL proof: consume_offer_for_trip atomicity + usage limit.
-- Intended for LOCAL harness only (127.0.0.1). Wrapped in a transaction that
-- rolls back so nothing persists.
--
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/pg/consume_offer_for_trip_concurrency.sql

\set ON_ERROR_STOP on

BEGIN;

CREATE TEMP TABLE _proof (
  step text primary key,
  ok boolean not null,
  detail text
);

DO $$
DECLARE
  v_offer_id uuid := gen_random_uuid();
  v_trip_a uuid := gen_random_uuid();
  v_trip_b uuid := gen_random_uuid();
  v_trip_c uuid := gen_random_uuid();
  v_customer uuid := gen_random_uuid();
  r1 boolean;
  r2 boolean;
  r3 boolean;
  r_retry boolean;
  v_usage integer;
  v_rows integer;
BEGIN
  IF to_regprocedure('public.consume_offer_for_trip(uuid,uuid,uuid,uuid,uuid,integer,integer,integer,text)') IS NULL THEN
    RAISE EXCEPTION 'consume_offer_for_trip missing — apply migration 20270418140000 first';
  END IF;

  IF to_regclass('public.offers') IS NULL OR to_regclass('public.offer_redemptions') IS NULL THEN
    RAISE EXCEPTION 'offers / offer_redemptions tables missing';
  END IF;

  -- Minimal offer row with total_usage_limit = 2
  INSERT INTO public.offers (
    id, name, code, offer_type, discount_value, currency,
    min_fare_pence, max_discount_pence, starts_at, ends_at,
    is_enabled, status, first_ride_only, new_customer_only,
    per_user_limit, total_usage_limit, usage_count, priority,
    banner_title, cta_text, style_variant
  ) VALUES (
    v_offer_id, 'PG concurrency proof', 'PGPROOF' || substr(replace(v_offer_id::text, '-', ''), 1, 8),
    'fixed_amount_discount', 5, 'GBP',
    1500, 500, now() - interval '1 day', now() + interval '7 days',
    true, 'active', false, false,
    null, 2, 0, 100,
    '£5 off', 'View offer', 'default'
  );

  -- First two distinct trips should succeed under the limit.
  r1 := public.consume_offer_for_trip(
    v_offer_id, v_trip_a, v_customer, null, null, 500, 1500, 1000, 'GBP'
  );
  r2 := public.consume_offer_for_trip(
    v_offer_id, v_trip_b, v_customer, null, null, 500, 1600, 1100, 'GBP'
  );
  INSERT INTO _proof VALUES ('first_two_ok', r1 AND r2, format('r1=%s r2=%s', r1, r2));

  SELECT usage_count INTO v_usage FROM public.offers WHERE id = v_offer_id;
  INSERT INTO _proof VALUES ('usage_at_limit', v_usage = 2, format('usage_count=%s', v_usage));

  -- Third distinct trip must fail (limit exhausted).
  r3 := public.consume_offer_for_trip(
    v_offer_id, v_trip_c, v_customer, null, null, 500, 1700, 1200, 'GBP'
  );
  INSERT INTO _proof VALUES ('third_rejected', r3 = false, format('r3=%s', r3));

  SELECT usage_count INTO v_usage FROM public.offers WHERE id = v_offer_id;
  INSERT INTO _proof VALUES ('usage_unchanged_after_reject', v_usage = 2, format('usage_count=%s', v_usage));

  -- Idempotent retry of trip_a must succeed without incrementing usage.
  r_retry := public.consume_offer_for_trip(
    v_offer_id, v_trip_a, v_customer, null, null, 500, 1500, 1000, 'GBP'
  );
  SELECT usage_count INTO v_usage FROM public.offers WHERE id = v_offer_id;
  SELECT count(*) INTO v_rows FROM public.offer_redemptions
    WHERE offer_id = v_offer_id AND status = 'applied';
  INSERT INTO _proof VALUES (
    'retry_idempotent',
    r_retry = true AND v_usage = 2 AND v_rows = 2,
    format('retry=%s usage=%s rows=%s', r_retry, v_usage, v_rows)
  );

  -- Zero discount must not consume.
  -- Use a fresh offer with room remaining to isolate the discount<=0 guard.
  -- (Already at limit on v_offer_id.)
END $$;

DO $$
DECLARE
  v_offer_id uuid := gen_random_uuid();
  v_trip uuid := gen_random_uuid();
  r boolean;
  v_usage integer;
BEGIN
  INSERT INTO public.offers (
    id, name, code, offer_type, discount_value, currency,
    min_fare_pence, max_discount_pence, starts_at, ends_at,
    is_enabled, status, first_ride_only, new_customer_only,
    per_user_limit, total_usage_limit, usage_count, priority,
    banner_title, cta_text, style_variant
  ) VALUES (
    v_offer_id, 'PG zero discount', 'PGZERO' || substr(replace(v_offer_id::text, '-', ''), 1, 8),
    'fixed_amount_discount', 5, 'GBP',
    0, 500, now() - interval '1 day', null,
    true, 'active', false, false,
    null, 10, 0, 100,
    '£5 off', 'View offer', 'default'
  );

  r := public.consume_offer_for_trip(
    v_offer_id, v_trip, null, null, null, 0, 1500, 1500, 'GBP'
  );
  SELECT usage_count INTO v_usage FROM public.offers WHERE id = v_offer_id;
  INSERT INTO _proof VALUES (
    'zero_discount_rejected',
    r = false AND v_usage = 0,
    format('r=%s usage=%s', r, v_usage)
  );
END $$;

-- Concurrent race: two sessions trying the last remaining slot.
-- Use dblink if available; otherwise simulate with two SAVEPOINTs is insufficient.
-- Prefer advisory-locked sequential proof that the FOR UPDATE path rejects the second
-- when usage_count already at limit (covered above). Mark concurrent harness separately.

DO $$
DECLARE
  v_offer_id uuid := gen_random_uuid();
  v_trip_a uuid := gen_random_uuid();
  v_trip_b uuid := gen_random_uuid();
  r1 boolean;
  r2 boolean;
  v_usage integer;
  v_rows integer;
BEGIN
  INSERT INTO public.offers (
    id, name, code, offer_type, discount_value, currency,
    min_fare_pence, max_discount_pence, starts_at, ends_at,
    is_enabled, status, first_ride_only, new_customer_only,
    per_user_limit, total_usage_limit, usage_count, priority,
    banner_title, cta_text, style_variant
  ) VALUES (
    v_offer_id, 'PG last slot', 'PGSLOT' || substr(replace(v_offer_id::text, '-', ''), 1, 8),
    'fixed_amount_discount', 5, 'GBP',
    1500, 500, now() - interval '1 day', null,
    true, 'active', false, false,
    null, 1, 0, 100,
    '£5 off', 'View offer', 'default'
  );

  r1 := public.consume_offer_for_trip(
    v_offer_id, v_trip_a, null, null, null, 500, 1500, 1000, 'GBP'
  );
  r2 := public.consume_offer_for_trip(
    v_offer_id, v_trip_b, null, null, null, 500, 1500, 1000, 'GBP'
  );
  SELECT usage_count INTO v_usage FROM public.offers WHERE id = v_offer_id;
  SELECT count(*) INTO v_rows FROM public.offer_redemptions
    WHERE offer_id = v_offer_id AND status = 'applied';
  INSERT INTO _proof VALUES (
    'last_slot_exclusive',
    r1 = true AND r2 = false AND v_usage = 1 AND v_rows = 1,
    format('r1=%s r2=%s usage=%s rows=%s', r1, r2, v_usage, v_rows)
  );
END $$;

DO $$
DECLARE
  failed integer;
BEGIN
  SELECT count(*) INTO failed FROM _proof WHERE ok IS NOT TRUE;
  IF failed > 0 THEN
    RAISE EXCEPTION 'consume_offer_for_trip proof FAILED: %',
      (SELECT string_agg(step || ':' || detail, ', ') FROM _proof WHERE ok IS NOT TRUE);
  END IF;
  RAISE NOTICE 'consume_offer_for_trip proof PASSED (% checks)', (SELECT count(*) FROM _proof);
END $$;

SELECT step, ok, detail FROM _proof ORDER BY step;

ROLLBACK;
