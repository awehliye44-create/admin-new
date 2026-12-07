-- HISTORICAL_UNCOLLECTED_WRITE_OFF — six reconciled historical trips (4799p).
-- Approved: directive 2026-12-07 09:54 §1 (restricted to these six trip ids).
--
-- Accounting treatment (verified before execution, see
-- docs/historical_uncollected_trips_write_off_execution_2026-12-07.md):
--   * Customer revenue in admin-finance-summary is capture based
--     (payments.captured_amount_pence). None of the six trips has a payments row
--     or a captured payment_session, so NO revenue was ever recognised and
--     NO revenue adjustment is posted (revenue_adjustment_pence = 0).
--   * Both passenger identities (ce4994da…, eea40258…) no longer exist in
--     auth.users / profiles / customers. customer_receivables.customer_id is a
--     FK to customers(id), so a WAIVED receivable row CANNOT be created for
--     these trips, and — for the same reason — no receivable-based automatic
--     collection path can ever target them. The write-off is therefore recorded
--     through the existing trip-level finance audit mechanism
--     (admin_payment_audit action 'finance_note', note_only, delta 0), exactly
--     once per trip (guarded by metadata.kind + trip_id).
--   * trips, payment_sessions and driver_wallet_ledger are NOT modified:
--     fare fields, unpaid payment_status, provider evidence and the posted
--     driver earnings / platform commission are preserved as-is.
--
-- Every assertion re-verifies the live row values that the approval was based
-- on; any drift aborts the whole transaction (no partial write-off).

DO $$
DECLARE
  -- trip_id, trip_code, passenger_id, final_fare_pence, payment_status, booking payment_session_id
  v_trips CONSTANT jsonb := '[
    {"id":"2c6b9382-4d71-4373-b231-8435ab83899c","code":"MK-260716-016","passenger":"ce4994da-82cc-4860-9b09-79f93ec1a6a3","fare":1388,"payment_status":"recovery_required","session":"0a79d5a3-4e6a-42f9-a4bb-3618a0ee6507"},
    {"id":"1b400492-ad8a-4c91-ade7-3e81e04888a2","code":"MK-260719-009","passenger":"eea40258-adb0-4431-a81e-04e92c2eb167","fare":840,"payment_status":"released","session":"98e2bf53-8f0f-4545-a8f9-b068a6b7172f"},
    {"id":"4a071644-f634-4da1-94d7-1682149660b6","code":"MK-260805-002","passenger":"eea40258-adb0-4431-a81e-04e92c2eb167","fare":500,"payment_status":"canceled","session":"bb3242ec-fc38-43a0-87f1-2983029d2f3f"},
    {"id":"7f2afbb1-83b0-4548-85d9-00e9f4eeb8f2","code":"MK-260805-003","passenger":"eea40258-adb0-4431-a81e-04e92c2eb167","fare":790,"payment_status":"canceled","session":"795e6542-959d-4406-aeac-e953dcba85ce"},
    {"id":"da3eb70a-7faa-4d32-b69a-d45dcf21f743","code":"MK-260805-005","passenger":"eea40258-adb0-4431-a81e-04e92c2eb167","fare":500,"payment_status":"canceled","session":"8e3413b3-f2ca-4bfb-87a3-776a63b4e227"},
    {"id":"7763b642-b9d6-42cf-af02-4074cc769a00","code":"MK-260805-006","passenger":"eea40258-adb0-4431-a81e-04e92c2eb167","fare":781,"payment_status":"canceled","session":"5f87a920-c31f-43cf-8b93-e269cfb5a174"}
  ]'::jsonb;
  v_kind CONSTANT text := 'HISTORICAL_UNCOLLECTED_WRITE_OFF';
  v_approval CONSTANT text := 'directive 2026-12-07 09:54 §1 HISTORICAL_UNCOLLECTED_WRITE_OFF';
  v_now timestamptz := now();
  v_total integer := 0;
  v_expected_total CONSTANT integer := 4799;
  rec jsonb;
  t public.trips%ROWTYPE;
  v_session public.payment_sessions%ROWTYPE;
  v_net integer;
  v_comm integer;
  v_captured_sessions integer;
  v_payments integer;
  v_receivables integer;
  v_audit_id uuid;
BEGIN
  IF jsonb_array_length(v_trips) <> 6 THEN
    RAISE EXCEPTION 'write-off: expected exactly 6 trips, got %', jsonb_array_length(v_trips);
  END IF;

  -- Fresh / CI databases: none of the six production trips exist — nothing to write off.
  IF NOT EXISTS (
    SELECT 1 FROM public.trips WHERE id IN (SELECT (e->>'id')::uuid FROM jsonb_array_elements(v_trips) e)
  ) THEN
    RAISE NOTICE 'write-off: none of the six trips exist in this database — no-op';
    RETURN;
  END IF;

  -- Exactly once: abort if a write-off audit row already exists for any of the six trips.
  IF EXISTS (
    SELECT 1 FROM public.admin_payment_audit a
    WHERE a.action = 'finance_note'
      AND a.metadata->>'kind' = v_kind
      AND a.trip_id IN (SELECT (e->>'id')::uuid FROM jsonb_array_elements(v_trips) e)
  ) THEN
    RAISE EXCEPTION 'write-off: a % audit row already exists for one of the six trips — refusing to duplicate', v_kind;
  END IF;

  FOR rec IN SELECT * FROM jsonb_array_elements(v_trips) LOOP
    SELECT * INTO t FROM public.trips WHERE id = (rec->>'id')::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'write-off %: trip % not found', rec->>'code', rec->>'id';
    END IF;

    -- Re-verify every fact the approval was based on.
    IF t.trip_code IS DISTINCT FROM (rec->>'code') THEN
      RAISE EXCEPTION 'write-off %: trip_code mismatch (%)', rec->>'code', t.trip_code;
    END IF;
    IF t.status IS DISTINCT FROM 'completed' THEN
      RAISE EXCEPTION 'write-off %: status % is not completed', rec->>'code', t.status;
    END IF;
    IF t.passenger_id IS DISTINCT FROM (rec->>'passenger')::uuid THEN
      RAISE EXCEPTION 'write-off %: passenger mismatch (%)', rec->>'code', t.passenger_id;
    END IF;
    IF t.final_fare_pence IS DISTINCT FROM (rec->>'fare')::integer THEN
      RAISE EXCEPTION 'write-off %: final_fare_pence % <> approved %', rec->>'code', t.final_fare_pence, rec->>'fare';
    END IF;
    IF t.payment_status IS DISTINCT FROM (rec->>'payment_status') THEN
      RAISE EXCEPTION 'write-off %: payment_status % <> expected %', rec->>'code', t.payment_status, rec->>'payment_status';
    END IF;
    IF coalesce(t.capture_amount_pence, 0) <> 0 THEN
      RAISE EXCEPTION 'write-off %: capture_amount_pence % — money was collected, not a write-off', rec->>'code', t.capture_amount_pence;
    END IF;
    IF coalesce(t.outstanding_balance_pence, 0) <> 0 THEN
      RAISE EXCEPTION 'write-off %: outstanding_balance_pence % unexpected', rec->>'code', t.outstanding_balance_pence;
    END IF;
    IF lower(coalesce(t.currency_code, 'gbp')) <> 'gbp' THEN
      RAISE EXCEPTION 'write-off %: currency % unexpected', rec->>'code', t.currency_code;
    END IF;
    IF t.payment_session_id IS DISTINCT FROM (rec->>'session')::uuid THEN
      RAISE EXCEPTION 'write-off %: payment_session_id % <> expected %', rec->>'code', t.payment_session_id, rec->>'session';
    END IF;

    -- Provider evidence: no captured session, no payments row (revenue never recognised), no receivable.
    SELECT count(*) INTO v_captured_sessions
      FROM public.payment_sessions s
     WHERE s.trip_id = t.id AND coalesce(s.captured_amount_pence, 0) > 0;
    IF v_captured_sessions <> 0 THEN
      RAISE EXCEPTION 'write-off %: % captured payment_sessions exist — not uncollected', rec->>'code', v_captured_sessions;
    END IF;
    SELECT count(*) INTO v_payments FROM public.payments p WHERE p.trip_id = t.id;
    IF v_payments <> 0 THEN
      RAISE EXCEPTION 'write-off %: % payments rows exist — revenue may have been recognised', rec->>'code', v_payments;
    END IF;
    SELECT count(*) INTO v_receivables FROM public.customer_receivables r WHERE r.source_trip_id = t.id;
    IF v_receivables <> 0 THEN
      RAISE EXCEPTION 'write-off %: % customer_receivables rows exist — collection path present', rec->>'code', v_receivables;
    END IF;
    -- Customer identity no longer exists → no receivable / collection path can target this trip.
    IF EXISTS (SELECT 1 FROM public.customers c WHERE c.id = t.passenger_id) THEN
      RAISE EXCEPTION 'write-off %: customers row exists for passenger % — receivable mechanism must be used instead', rec->>'code', t.passenger_id;
    END IF;
    SELECT * INTO v_session FROM public.payment_sessions WHERE id = t.payment_session_id;
    IF NOT FOUND OR lower(v_session.status::text) <> 'cancelled' THEN
      RAISE EXCEPTION 'write-off %: booking session % not cancelled (%)', rec->>'code', t.payment_session_id, v_session.status;
    END IF;

    -- Driver earnings / commission already posted are preserved, recorded for the audit trail only.
    SELECT coalesce(sum(amount_pence), 0) INTO v_net
      FROM public.driver_wallet_ledger WHERE related_trip_id = t.id AND type = 'TRIP_EARNING_NET';
    SELECT coalesce(sum(amount_pence), 0) INTO v_comm
      FROM public.driver_wallet_ledger WHERE related_trip_id = t.id AND type = 'PLATFORM_COMMISSION';

    -- Trip-level write-off record via the existing finance_note mechanism (note_only, delta 0).
    INSERT INTO public.admin_payment_audit
      (trip_id, admin_user_id, action, reason, amount_pence_before, amount_pence_after, delta_pence,
       provider, provider_payment_id, metadata, created_at)
    VALUES
      (t.id, NULL, 'finance_note',
       v_kind || ' ' || t.trip_code || ': ' || t.final_fare_pence || 'p uncollected fare written off — never to be collected; no customer charge, no driver reversal, no revenue adjustment',
       0, 0, 0, 'revolut', v_session.provider_order_id,
       jsonb_build_object(
         'note_only', true,
         'kind', v_kind,
         'approval', v_approval,
         'idempotency_key', 'historical_write_off:' || t.id::text,
         'trip_code', t.trip_code,
         'completed_at', t.completed_at,
         'passenger_id', t.passenger_id,
         'customer_identity_exists', false,
         'written_off_pence', t.final_fare_pence,
         'write_off_basis', 'trips.final_fare_pence (final_customer_fare_pence + waiting charge)',
         'booking_session_id', t.payment_session_id,
         'booking_session_status', v_session.status::text,
         'booking_provider_order_id', v_session.provider_order_id,
         'authorised_amount_pence', v_session.authorised_amount_pence,
         'before', jsonb_build_object('payment_status', t.payment_status, 'payment_hold_status', t.payment_hold_status, 'capture_amount_pence', 0, 'financial_outcome', t.financial_outcome),
         'after',  jsonb_build_object('payment_status', t.payment_status, 'payment_hold_status', t.payment_hold_status, 'capture_amount_pence', 0, 'financial_outcome', t.financial_outcome),
         'revenue_recognised_pence', 0,
         'revenue_adjustment_pence', 0,
         'driver_net_posted_pence', v_net,
         'platform_commission_posted_pence', v_comm,
         'driver_earnings_reversed', false,
         'customer_charged', false,
         'collection_eligible', false
       ), v_now)
    RETURNING id INTO v_audit_id;

    v_total := v_total + t.final_fare_pence;
    RAISE NOTICE 'write-off %: % p recorded (admin_payment_audit %)', t.trip_code, t.final_fare_pence, v_audit_id;
  END LOOP;

  IF v_total <> v_expected_total THEN
    RAISE EXCEPTION 'write-off: total % <> approved %', v_total, v_expected_total;
  END IF;

  RAISE NOTICE '% complete: 6 trips, % p, revenue adjustment 0', v_kind, v_total;
END $$;
