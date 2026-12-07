-- Approved 2026-12-07 08:16 UTC (directive §1): remove the 65 confirmed test-fixture payment
-- sessions, keep a full-row recovery archive, and add a narrow detection so fixture residue
-- cannot accumulate again. Read-only reconciliation:
-- docs/payment_sessions_historical_reconciliation_2026-12-07.md
--
-- Fixture identity (every one of the 65 rows satisfies ALL of these):
--   * status = 'dispatching' (a literal no production code path writes)
--   * trip_id IS NULL, parent_session_id IS NULL, provider_payment_id IS NULL
--   * provider_order_id is self-referential synthetic: 'smoke-order-'||id | 'o-'||id | 'cash-'||id
--   * client_action_id ends with the row's own id
--   * user_id has no auth.users row (synthetic owner); customer_id IS NULL
--   * captured / refunded amounts are 0 or NULL; created 2026-08-06 .. 2026-09-04
--   * zero dependent rows in every table with a FK to payment_sessions except
--     trips.payment_session_id (62 cancelled/expired fixture trips, ON DELETE SET NULL)
-- The explicit id list below bounds the delete to exactly these rows; the predicate is
-- re-asserted inside the transaction and the statement aborts on any count mismatch.

CREATE TABLE IF NOT EXISTS public.payment_sessions_fixture_cleanup_archive (
  id uuid PRIMARY KEY,
  cleanup_batch text NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now(),
  row_data jsonb NOT NULL,
  linked_trip_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
);
COMMENT ON TABLE public.payment_sessions_fixture_cleanup_archive IS
  'Full-row copies of payment_sessions removed as confirmed non-financial test fixtures. Recovery: INSERT INTO payment_sessions SELECT * FROM jsonb_populate_record(null::payment_sessions, row_data).';
ALTER TABLE public.payment_sessions_fixture_cleanup_archive ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_sessions_fixture_cleanup_archive FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_sessions_fixture_cleanup_archive TO service_role;

DO $cleanup$
DECLARE
  v_batch constant text := 'fixture_cleanup_2026-12-07_directive_s1';
  v_expected constant int := 65;
  v_ids constant uuid[] := ARRAY[
      'dd65caf6-362e-4230-956c-0690ad19b9f3'::uuid,
      'b1a5f2e2-ec51-424c-975e-f7ee0257d84e'::uuid,
      '0ccdb318-d6cb-454f-bd12-64119693c910'::uuid,
      '2a6c3906-e3f1-4647-84d1-da0f00acda93'::uuid,
      'c1cd6ab4-d40e-402f-9f02-73922bf82a16'::uuid,
      '1b4a0c1e-1d30-49f7-8765-c02c8f3570c6'::uuid,
      '83137aa2-468c-4550-8d40-94ca24de6ab3'::uuid,
      '2f8ceb14-d804-4d92-882f-3512843110c8'::uuid,
      'b9d4efa6-84bd-470b-b1a2-de02510fdd94'::uuid,
      '821ad375-fe0a-49fe-a658-d72012d74014'::uuid,
      '53f02a53-5403-48c0-8843-61343b0fbb7d'::uuid,
      'ffa1242e-20af-4cf8-b3b1-1b6113bc447b'::uuid,
      '3f4e80bc-ab8b-497a-badd-864da5493ff7'::uuid,
      '3a98880c-0ef8-4cd5-a77a-6d42ab4cec92'::uuid,
      '6aabe87a-84b7-40d9-af5d-20c17a98ab97'::uuid,
      'af9e607c-d405-44a6-b9bb-6a01e004ba01'::uuid,
      '9c45e0d0-9743-4639-b335-5effb2dbe745'::uuid,
      'b1e57994-aa84-45b5-b0fb-8ab65feb9266'::uuid,
      '014348ef-c931-4730-aa1c-6832aedfd5d8'::uuid,
      '8a4a4710-5d36-4c89-8d43-d2b42d50ae7e'::uuid,
      'aa5dd207-0094-41fe-8ecb-055d5b22109d'::uuid,
      'ae6191d0-668d-4ba2-9e61-ab190ab4b584'::uuid,
      '413ad088-f8ba-4ed0-8f57-4b20ed1d77c3'::uuid,
      'f518c92b-7ddf-4d75-a94d-b8ecef1024a6'::uuid,
      'e75994f3-0061-4415-afa5-56245b8407a6'::uuid,
      '3a76ef2f-008a-4b24-9a39-51f54da86c66'::uuid,
      'f37bc25b-e94f-47ee-9ef8-85895c910439'::uuid,
      '6260ba8f-b471-439d-a569-b71390a493c7'::uuid,
      '7ce31f47-7f51-4349-bb1b-ea6da3e39ea0'::uuid,
      '83516afd-a12a-418c-934c-b5ab99bea496'::uuid,
      'ea334280-2400-45ef-a6ab-b6e8cb78c689'::uuid,
      'c4178bf0-a51d-45a5-8a13-fa5e779ff0af'::uuid,
      '571ac171-84b2-4812-9adb-1ac914bd62b9'::uuid,
      '5cfe82b6-59f1-4512-9d55-136cacd0b1d1'::uuid,
      '74fc5295-cc50-4f5f-9b09-4f8342e292f8'::uuid,
      '0c0047e0-9a27-40e9-9e95-4832ffe62529'::uuid,
      'f3640890-f33a-431f-84cd-4f6b8c8c9764'::uuid,
      '0f9fff04-2648-44a2-8202-ada1916dec09'::uuid,
      'ec60968f-e920-4390-9dfc-74d1842aeeef'::uuid,
      'e924f6eb-714e-44d6-af9d-cf20988c4f30'::uuid,
      '04871849-1fff-48dc-96d9-f158676b3ed3'::uuid,
      'e7ef902e-c3e4-42cf-976b-bb9c5fd32d00'::uuid,
      'e6690dff-2a09-4806-aacc-9b80626d24ab'::uuid,
      'fb842520-be64-44c1-b3e9-9d9282455a75'::uuid,
      'e464cd70-18c9-4990-b236-5d741f73bdf6'::uuid,
      'c94f71b3-78ea-4484-a674-aac7da710018'::uuid,
      'abd0408f-d341-448e-8050-958bb2636cbf'::uuid,
      '6f5c463b-25cd-4312-910d-9dd26326488d'::uuid,
      'a42c8b68-6120-4b26-893f-1e523d20b62d'::uuid,
      '2a0459aa-ab9e-4117-8aea-14dff9d85115'::uuid,
      '7e0839c6-53f7-406b-9840-ae490fd812c0'::uuid,
      '0e9b135f-1d51-422c-99a7-f899aaf25ef2'::uuid,
      '9fe2bce9-a76e-46c7-bc39-d5294e4958fa'::uuid,
      '70fe83f0-6b09-40fb-b413-510ef6dee454'::uuid,
      '92d409e5-fb4c-4982-b4a3-bcf17c1eec67'::uuid,
      '20e70ea8-68d8-4aa7-8fce-6a0a7a5e81f0'::uuid,
      'e916a325-508f-4e0f-b24e-020f9c3a842b'::uuid,
      'ab8e768d-a374-476d-a312-91f77a085062'::uuid,
      '1d013dc8-6dfe-4910-9c64-800bd4c15b19'::uuid,
      'df9240d8-1bcf-4291-9da1-92deb01960b8'::uuid,
      '6a49a1d1-f4b8-4c93-986a-9e2f67227a0e'::uuid,
      'bfb3e7f3-4bdb-42ef-bc0c-70a52d6508a6'::uuid,
      '6771b374-b91c-4665-b323-b73bdf0e148c'::uuid,
      '4b9ee3ff-5b48-4e5d-890a-18425c41a829'::uuid,
      'a2f9f104-14f3-4895-92b2-e58ceeb907ab'::uuid
  ];
  v_matched int;
  v_archived int;
  v_deleted int;
  v_dep int;
BEGIN
  IF array_length(v_ids, 1) <> v_expected THEN
    RAISE EXCEPTION 'fixture id list has % entries, expected %', array_length(v_ids, 1), v_expected;
  END IF;

  SELECT count(*) INTO v_matched
  FROM public.payment_sessions ps
  WHERE ps.id = ANY (v_ids)
    AND ps.status = 'dispatching'
    AND ps.trip_id IS NULL
    AND ps.parent_session_id IS NULL
    AND ps.provider_payment_id IS NULL
    AND ps.customer_id IS NULL
    AND coalesce(ps.captured_amount_pence, 0) = 0
    AND coalesce(ps.refunded_amount_pence, 0) = 0
    AND ps.created_at < '2026-09-05'::timestamptz
    AND (ps.provider_order_id = 'smoke-order-' || ps.id::text
      OR ps.provider_order_id = 'o-' || ps.id::text
      OR ps.provider_order_id = 'cash-' || ps.id::text)
    AND ps.client_action_id LIKE '%' || ps.id::text
    AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = ps.user_id);
  -- Fresh databases (CI bootstrap, local) never contained these production fixture rows:
  -- when NONE of the listed ids exist at all the one-shot cleanup is a no-op. Any partial
  -- presence (1..64, or ids present but failing the bounded predicate) still aborts.
  IF v_matched = 0 AND NOT EXISTS (SELECT 1 FROM public.payment_sessions WHERE id = ANY (v_ids)) THEN
    RAISE NOTICE 'fixture cleanup %: none of the % fixture ids exist in this database — no-op', v_batch, v_expected;
    RETURN;
  END IF;
  IF v_matched <> v_expected THEN
    RAISE EXCEPTION 'fixture predicate matched % rows, expected % — aborting', v_matched, v_expected;
  END IF;

  -- No financial dependents (FK tables other than trips.payment_session_id).
  SELECT
      (SELECT count(*) FROM public.booking_payment_quotes WHERE consumed_payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.customer_receivable_events WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.customer_receivables WHERE reserved_payment_session_id = ANY (v_ids) OR source_payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.driver_earning_settlement WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_authorization_ledger WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_financial_events WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_financial_operations WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_session_authorisations WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_session_receivable_allocations WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_session_refunds WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_session_release_evidence_backfill WHERE payment_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.payment_sessions WHERE parent_session_id = ANY (v_ids))
    + (SELECT count(*) FROM public.provider_fee_adjustments WHERE payment_session_id = ANY (v_ids))
  INTO v_dep;
  IF v_dep <> 0 THEN
    RAISE EXCEPTION 'fixture sessions have % financial dependent rows — aborting', v_dep;
  END IF;

  -- Linked trips must themselves be inert fixtures (terminal, never assigned).
  SELECT count(*) INTO v_dep
  FROM public.trips t
  WHERE t.payment_session_id = ANY (v_ids)
    AND (t.status NOT IN ('cancelled', 'expired') OR t.driver_id IS NOT NULL);
  IF v_dep <> 0 THEN
    RAISE EXCEPTION '% linked trips are not inert fixtures — aborting', v_dep;
  END IF;

  INSERT INTO public.payment_sessions_fixture_cleanup_archive (id, cleanup_batch, row_data, linked_trip_ids)
  SELECT ps.id, v_batch, to_jsonb(ps),
         coalesce((SELECT array_agg(t.id) FROM public.trips t WHERE t.payment_session_id = ps.id), '{}'::uuid[])
  FROM public.payment_sessions ps
  WHERE ps.id = ANY (v_ids);
  GET DIAGNOSTICS v_archived = ROW_COUNT;
  IF v_archived <> v_expected THEN
    RAISE EXCEPTION 'archived % rows, expected %', v_archived, v_expected;
  END IF;

  DELETE FROM public.payment_sessions ps WHERE ps.id = ANY (v_ids);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> v_expected THEN
    RAISE EXCEPTION 'deleted % rows, expected %', v_deleted, v_expected;
  END IF;

  RAISE NOTICE 'fixture cleanup %: archived % / deleted %', v_batch, v_archived, v_deleted;
END
$cleanup$;

-- Narrow detection: Revolut-provider sessions whose provider_order_id is not a Revolut order
-- UUID, or that carry the fixture marker / non-production 'dispatching' status. Cash and other
-- non-provider payment models are deliberately out of scope (payment_provider <> 'revolut').
CREATE OR REPLACE FUNCTION public.ops_detect_invalid_provider_order_ids()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; v_fixture int := 0; rec record;
BEGIN
  SELECT count(*) FILTER (WHERE ps.payment_provider = 'revolut'
                            AND ps.provider_order_id IS NOT NULL
                            AND ps.provider_order_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
         count(*) FILTER (WHERE ps.status::text = 'dispatching'
                            OR ps.metadata ? 'cursor_smoke'
                            OR ps.booking_snapshot ? 'cursor_smoke')
  INTO v_count, v_fixture
  FROM public.payment_sessions ps
  WHERE ps.created_at >= now() - interval '90 days';

  IF v_count + v_fixture > 0 THEN
    FOR rec IN
      SELECT ps.id, ps.payment_provider, ps.provider_order_id, ps.status::text AS status, ps.created_at
      FROM public.payment_sessions ps
      WHERE ps.created_at >= now() - interval '90 days'
        AND ((ps.payment_provider = 'revolut' AND ps.provider_order_id IS NOT NULL
              AND ps.provider_order_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
             OR ps.status::text = 'dispatching'
             OR ps.metadata ? 'cursor_smoke' OR ps.booking_snapshot ? 'cursor_smoke')
      ORDER BY ps.created_at DESC
      LIMIT 20
    LOOP
      PERFORM public.ops_upsert_alert(
        'invalid_provider_order_id:' || rec.id::text,
        'payment', 'warning', 'detection', 'backend',
        'Non-provider payment session record',
        'payment_sessions row with a provider_order_id that cannot be a Revolut order or with fixture markers (' || coalesce(rec.provider_order_id, 'null') || ', status ' || rec.status || ').',
        NULL, NULL, rec.id, NULL, 'payment_session', rec.id::text,
        jsonb_build_object('payment_provider', rec.payment_provider, 'provider_order_id', rec.provider_order_id, 'status', rec.status, 'created_at', rec.created_at)
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object('invalid_provider_order_ids', v_count + v_fixture);
END;
$function$;
REVOKE ALL ON FUNCTION public.ops_detect_invalid_provider_order_ids() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_detect_invalid_provider_order_ids() TO service_role;

CREATE OR REPLACE FUNCTION public.ops_run_all_detections()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_results jsonb := '{}'::jsonb;
  v_partial jsonb;
BEGIN
  -- Money integrity
  BEGIN SELECT ops_detect_missing_commissions() INTO v_partial;
    v_results := v_results || jsonb_build_object('missing_commissions', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('missing_commissions_error', SQLERRM); END;

  BEGIN SELECT ops_detect_missing_earnings() INTO v_partial;
    v_results := v_results || jsonb_build_object('missing_earnings', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('missing_earnings_error', SQLERRM); END;

  BEGIN SELECT ops_detect_failed_payments() INTO v_partial;
    v_results := v_results || jsonb_build_object('failed_payments', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('failed_payments_error', SQLERRM); END;

  BEGIN SELECT ops_detect_failed_payouts() INTO v_partial;
    v_results := v_results || jsonb_build_object('failed_payouts', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('failed_payouts_error', SQLERRM); END;

  BEGIN SELECT ops_detect_payment_gaps() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('payment_gaps_error', SQLERRM); END;

  BEGIN SELECT ops_detect_commission_gaps()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('commission_gaps_error', SQLERRM); END;

  BEGIN SELECT ops_detect_earning_gaps() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('earning_gaps_error', SQLERRM); END;

  BEGIN SELECT ops_detect_payout_failures() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('payout_failures_error', SQLERRM); END;

  -- Dispatch
  BEGIN SELECT ops_detect_stuck_dispatch() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('stuck_dispatch_error', SQLERRM); END;

  BEGIN SELECT ops_detect_dispatch_timeout_exceeded() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dispatch_timeout_error', SQLERRM); END;

  BEGIN SELECT ops_detect_notification_failures() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('notification_failures_error', SQLERRM); END;

  -- Duplication (53245 + 73051)
  BEGIN SELECT ops_detect_duplicate_payments()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_payments_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_commissions() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_commissions', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_commissions_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_bookings() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_bookings', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_bookings_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_payouts()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_payouts_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_earnings() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_earnings', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_earnings_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_dispatches() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_dispatches', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_dispatch_error', SQLERRM); END;

  BEGIN SELECT ops_detect_repeated_webhooks() INTO v_partial;
    v_results := v_results || jsonb_build_object('repeated_webhooks', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('repeated_webhooks_error', SQLERRM); END;

  BEGIN SELECT ops_detect_repeated_guest_submissions() INTO v_partial;
    v_results := v_results || jsonb_build_object('repeated_guest_submissions', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('repeated_guest_error', SQLERRM); END;

  -- Guest booking (53245)
  BEGIN SELECT ops_detect_guest_quote_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_quote_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_quote_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_checkout_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_checkout_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_checkout_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_booking_not_confirmed() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_booking_not_confirmed', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_not_confirmed_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_dropoffs() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_dropoffs', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_dropoffs_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_latency() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_latency', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_latency_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_booking_failures()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_booking_error', SQLERRM); END;

  -- Log-based (53245) — requires ops_logs production writer
  BEGIN SELECT ops_detect_error_spikes() INTO v_partial;
    v_results := v_results || jsonb_build_object('error_spikes', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('error_spikes_error', SQLERRM); END;

  BEGIN SELECT ops_detect_fatal_logs() INTO v_partial;
    v_results := v_results || jsonb_build_object('fatal_logs', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('fatal_logs_error', SQLERRM); END;

  BEGIN SELECT ops_detect_5xx_spikes() INTO v_partial;
    v_results := v_results || jsonb_build_object('5xx_spikes', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('5xx_spikes_error', SQLERRM); END;

  BEGIN SELECT ops_detect_latency_spikes() INTO v_partial;
    v_results := v_results || jsonb_build_object('latency_spikes', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('latency_spikes_error', SQLERRM); END;

  BEGIN SELECT ops_detect_edge_function_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('edge_function_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('edge_fn_error', SQLERRM); END;

  BEGIN SELECT ops_detect_webhook_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('webhook_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('webhook_failures_error', SQLERRM); END;

  BEGIN SELECT ops_detect_log_anomalies()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('log_anomalies_error', SQLERRM); END;

  -- App performance
  BEGIN SELECT ops_detect_customer_app_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('customer_app_error', SQLERRM); END;

  BEGIN SELECT ops_detect_driver_app_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('driver_app_error', SQLERRM); END;

  BEGIN SELECT ops_detect_admin_panel_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('admin_panel_error', SQLERRM); END;

  BEGIN SELECT ops_detect_corporate_web_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('corporate_web_error', SQLERRM); END;

  BEGIN SELECT ops_detect_corporate_booking_issues() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('corporate_booking_error', SQLERRM); END;

  BEGIN SELECT ops_detect_slow_screens() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('slow_screens_error', SQLERRM); END;

  BEGIN SELECT ops_detect_money_screen_delays() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('money_delays_error', SQLERRM); END;

  BEGIN SELECT ops_detect_api_latency_spikes() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('api_latency_error', SQLERRM); END;

  BEGIN SELECT ops_detect_version_issues() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('version_issues_error', SQLERRM); END;

  -- Phase 1 backend workflow detectors
  BEGIN SELECT ops_detect_contradictory_trip_state() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('contradictory_state_error', SQLERRM); END;

  BEGIN SELECT ops_detect_rematch_assignment_failed() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('rematch_error', SQLERRM); END;

  BEGIN SELECT ops_detect_offer_presets_missing() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('presets_missing_error', SQLERRM); END;

  BEGIN SELECT ops_detect_workflow_event_spikes() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('workflow_spikes_error', SQLERRM); END;

  -- Financial hygiene: provider order ids that cannot belong to Revolut (fixture residue)
  BEGIN SELECT ops_detect_invalid_provider_order_ids() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('invalid_provider_order_ids_error', SQLERRM); END;

  RETURN v_results;
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('error', SQLERRM, 'partial_results', v_results);
END;
$function$
;
