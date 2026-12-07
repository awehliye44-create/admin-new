-- D2 (SEC-2026-12-07-01 / WhatsApp v2 migration report §8.4): ops_detect_missing_commissions traced against the
-- authoritative financial SSOT for every payment / collection model that exists in production.
--
-- Evidence (read-only trace, 2026-12-07, all completed trips):
--   * PLATFORM_COLLECTED (card / Apple Pay / Google Pay, policy PLATFORM_PREPAID): commission is realised at capture as
--     trips.commission_pence and the driver entitlement as exactly one driver_wallet_ledger row of type
--     TRIP_EARNING_NET (canonical poster: _shared/onecabFinanceLedger.ts / canonicalTypedWalletPostingSSOT.ts).
--     181/181 captured trips carry commission_pence > 0 and one TRIP_EARNING_NET row; 179/181 satisfy
--     commission_pence + TRIP_EARNING_NET = COALESCE(gross_fare_pence, final_fare_pence) (the two exceptions are
--     null-fare fixture leftovers that the gross > 0 filter excludes). The canonical architecture never writes a
--     `payments` row with commission_amount_pence, and PLATFORM_COMMISSION ledger rows exist for only 22 trips —
--     the previous detector expected one of those two and therefore flagged every captured card trip
--     (0/77 trips in the last 10 weeks could satisfy it).
--   * DRIVER_COLLECTED_COMMISSION_WALLET (cash, policy DRIVER_COLLECTS_UPFRONT): commission is realised either as a
--     driver_commission_wallet_ledger COMMISSION_DEDUCTION entry (commission wallet gate on) or, in the legacy
--     ledger, as CASH_COMMISSION_DEBT / PLATFORM_COMMISSION / COMPANY_COMMISSION. TRIP_EARNING_NET is forbidden for
--     this model (FINANCIAL_MODEL_VIOLATION), so it is never expected here.
--   * No corporate / deferred collection model has ever completed a trip; such trips fall back to the
--     PLATFORM_COLLECTED rules by their payment_method (non-cash) so they are still observed.
--
-- Scope: detection and classification only. No change to capture, commission rates, driver earnings, wallet ledger,
-- settlement or payment records. Same detector signature; ops_run_all_detections is unchanged.

-- -----------------------------------------------------------------------------------------------------------------
-- 1. Classifier: one trip → classification against the authoritative evidence for its payment model.
-- -----------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ops_classify_trip_commission(p_trip_id uuid)
RETURNS TABLE (
  classification text,
  model text,
  payment_status text,
  gross_fare_pence integer,
  commission_pence integer,
  evidence jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  t record;
  v_model text;
  v_gross integer;
  v_comm integer;
  v_net_count integer := 0;
  v_net_sum integer := 0;
  v_cw_count integer := 0;
  v_cash_debt_count integer := 0;
  v_legacy_comm_count integer := 0;
  v_class text;
  v_evidence jsonb;
BEGIN
  SELECT
    tr.id, tr.status, tr.payment_status, tr.payment_method, tr.financial_model::text AS financial_model,
    COALESCE(tr.gross_fare_pence, tr.final_fare_pence, 0) AS gross,
    COALESCE(tr.commission_pence, 0) AS comm
  INTO t
  FROM public.trips tr
  WHERE tr.id = p_trip_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::integer, NULL::integer, '{}'::jsonb;
    RETURN;
  END IF;

  v_gross := t.gross;
  v_comm := t.comm;

  v_model := CASE
    WHEN t.financial_model = 'DRIVER_COLLECTED_COMMISSION_WALLET'
      OR UPPER(COALESCE(t.payment_method, '')) = 'CASH'
    THEN 'driver_collected'
    ELSE 'platform_collected'
  END;

  IF t.status <> 'completed' OR v_gross <= 0 THEN
    RETURN QUERY SELECT 'not_applicable'::text, v_model, t.payment_status, v_gross, v_comm,
      jsonb_build_object('reason', CASE WHEN t.status <> 'completed' THEN 'not_completed' ELSE 'zero_fare' END);
    RETURN;
  END IF;

  IF v_model = 'platform_collected' THEN
    SELECT count(*), COALESCE(sum(l.amount_pence), 0)
      INTO v_net_count, v_net_sum
    FROM public.driver_wallet_ledger l
    WHERE l.related_trip_id = t.id AND l.type = 'TRIP_EARNING_NET';

    v_evidence := jsonb_build_object(
      'ssot', 'trips.commission_pence + driver_wallet_ledger.TRIP_EARNING_NET',
      'trip_earning_net_rows', v_net_count,
      'trip_earning_net_sum_pence', v_net_sum,
      'commission_plus_net_pence', v_comm + v_net_sum
    );

    IF COALESCE(t.payment_status, '') NOT IN ('captured', 'partially_refunded', 'refunded', 'paid', 'succeeded') THEN
      -- Commission is only realised at capture; uncaptured completed trips belong to the payment detectors.
      v_class := 'awaiting_capture';
    ELSIF v_net_count > 1 THEN
      v_class := 'duplicate';
    ELSIF v_net_count = 0 OR v_comm <= 0 THEN
      v_class := 'missing';
    ELSIF t.payment_status = 'captured' AND v_comm + v_net_sum <> v_gross THEN
      -- Canonical identity: commission + driver entitlement = fare (tips are credited separately as DRIVER_TIP_CREDIT).
      -- Refund-adjusted trips are excluded from the arithmetic check (evidence rows still required above).
      v_class := 'incorrect';
    ELSE
      v_class := 'ok';
    END IF;
  ELSE
    SELECT count(*) INTO v_cw_count
    FROM public.driver_commission_wallet_ledger w
    WHERE w.trip_id = t.id AND w.entry_type = 'COMMISSION_DEDUCTION';

    SELECT count(*) INTO v_cash_debt_count
    FROM public.driver_wallet_ledger l
    WHERE l.related_trip_id = t.id AND l.type = 'CASH_COMMISSION_DEBT' AND l.amount_pence <> 0;

    SELECT count(*) INTO v_legacy_comm_count
    FROM public.driver_wallet_ledger l
    WHERE l.related_trip_id = t.id
      AND l.type IN ('PLATFORM_COMMISSION', 'COMPANY_COMMISSION')
      AND l.amount_pence <> 0;

    v_evidence := jsonb_build_object(
      'ssot', 'driver_commission_wallet_ledger.COMMISSION_DEDUCTION | driver_wallet_ledger.CASH_COMMISSION_DEBT/PLATFORM_COMMISSION',
      'commission_deduction_rows', v_cw_count,
      'cash_commission_debt_rows', v_cash_debt_count,
      'legacy_commission_rows', v_legacy_comm_count
    );

    IF v_cw_count > 1 OR v_cash_debt_count > 1 THEN
      v_class := 'duplicate';
    ELSIF v_cw_count = 0 AND v_cash_debt_count = 0 AND v_legacy_comm_count = 0 THEN
      v_class := 'missing';
    ELSE
      v_class := 'ok';
    END IF;
  END IF;

  RETURN QUERY SELECT v_class, v_model, t.payment_status, v_gross, v_comm, v_evidence;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_classify_trip_commission(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_classify_trip_commission(uuid) TO service_role;

COMMENT ON FUNCTION public.ops_classify_trip_commission(uuid) IS
  'D2: classifies a trip''s commission evidence per payment model (ok | missing | duplicate | incorrect | awaiting_capture | not_applicable). Read-only.';

-- -----------------------------------------------------------------------------------------------------------------
-- 2. Detector: same signature, now driven by the classifier. Emits commission_missing / commission_duplicate /
--    commission_incorrect (one open event per trip and type), never for awaiting_capture or ok.
-- -----------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ops_detect_missing_commissions()
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_count int := 0;
  r record;
  c record;
  v_event_type text;
  v_severity text;
BEGIN
  FOR r IN
    SELECT t.id AS trip_id, t.driver_id, t.service_area_id
    FROM public.trips t
    WHERE t.status = 'completed'
      AND t.completed_at > now() - interval '24 hours'
      AND COALESCE(t.gross_fare_pence, t.final_fare_pence, 0) > 0
  LOOP
    SELECT * INTO c FROM public.ops_classify_trip_commission(r.trip_id);

    IF c.classification NOT IN ('missing', 'duplicate', 'incorrect') THEN
      CONTINUE;
    END IF;

    v_event_type := 'commission_' || c.classification;
    v_severity := CASE c.classification WHEN 'incorrect' THEN 'high' ELSE 'critical' END;

    IF EXISTS (
      SELECT 1 FROM public.ops_events oe
      WHERE oe.trip_id = r.trip_id
        AND oe.event_type = v_event_type
        AND oe.resolved = false
    ) THEN
      CONTINUE;
    END IF;

    PERFORM public.ops_record_event(
      v_event_type, 'commission', v_severity, 'backend',
      r.trip_id, r.driver_id, NULL, NULL, NULL, r.service_area_id,
      c.gross_fare_pence, NULL,
      CASE c.classification
        WHEN 'missing' THEN 'Completed ' || c.model || ' trip has no commission evidence in the canonical financial SSOT'
        WHEN 'duplicate' THEN 'Completed ' || c.model || ' trip has duplicate commission / entitlement rows'
        ELSE 'Completed ' || c.model || ' trip commission + driver entitlement does not equal the fare'
      END,
      jsonb_build_object(
        'detector_version', 'payment_model_ssot_2026-12-07',
        'classification', c.classification,
        'model', c.model,
        'payment_status', c.payment_status,
        'gross_fare_pence', c.gross_fare_pence,
        'commission_pence', c.commission_pence
      ) || COALESCE(c.evidence, '{}'::jsonb)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.ops_detect_missing_commissions() IS
  'D2: commission detector driven by ops_classify_trip_commission (per payment model SSOT). Detection only.';
