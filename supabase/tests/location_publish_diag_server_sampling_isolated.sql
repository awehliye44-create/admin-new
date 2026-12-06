-- ============================================================================
-- record_driver_location_publish_diag server-side sampling — behavioural check (LOCAL DB ONLY)
--   migrations under test: 20270310172000_location_publish_diag_server_sampling.sql
--                          20270310173000_location_publish_diag_accepted_echo_code.sql
--
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/tests/location_publish_diag_server_sampling_isolated.sql
--
-- Service-role context (no auth.uid). Rows are tagged with a synthetic source
-- and deleted at the end. Fails (RAISE) on any wrong count.
-- ============================================================================
\set ON_ERROR_STOP on
\set QUIET on
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);
SELECT set_config('request.jwt.claim.role', 'service_role', false);

DO $$
DECLARE
  v_drv uuid;
  n_rpc_ok int; n_rejected int; n_failed int; n_client_sampled int; n_old_client int; n_noseq int; n_customer int; n_echo_ok int; n_echo_rejected int;
BEGIN
  SELECT id INTO v_drv FROM public.drivers WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1;
  IF v_drv IS NULL THEN RAISE EXCEPTION 'BLOCKER: no local driver'; END IF;

  -- healthy rpc rows, 100 sequential samples → exactly 5 (seq % 20 = 0)
  SELECT count(public.record_driver_location_publish_diag('rpc','NO_ACTIVE_TRIP',v_drv,NULL,'foreground','diag_iso_test',now(),s,true,false,true,'accepted',true,false,false,'RPC',NULL,NULL,'{}'::jsonb))
    INTO n_rpc_ok FROM generate_series(1,100) s;
  -- problem rows always kept
  SELECT count(public.record_driver_location_publish_diag('rpc','PRESENCE_REJECTED',v_drv,NULL,'foreground','diag_iso_test',now(),s,true,false,true,'rejected',false,false,false,'RPC',NULL,NULL,'{}'::jsonb))
    INTO n_rejected FROM generate_series(1,20) s;
  SELECT count(public.record_driver_location_publish_diag('driver_client','CLIENT_RPC_FAILED',v_drv,NULL,'background','diag_iso_test',now(),s,true,true,true,'failed',false,false,false,'DURABLE_LATCH',true,'PGRST000','{}'::jsonb))
    INTO n_failed FROM generate_series(1,20) s;
  -- client-sampled healthy rows stored as sent
  SELECT count(public.record_driver_location_publish_diag('driver_client','BG_RPC_PRESENCE_OK',v_drv,NULL,'background','diag_iso_test',now(),s,true,true,true,'accepted',true,false,false,'DURABLE_LATCH',true,NULL,'{"client_sampled":true}'::jsonb))
    INTO n_client_sampled FROM generate_series(1,20) s;
  -- pre-OTA client healthy rows (no marker) → 1 in 20
  SELECT count(public.record_driver_location_publish_diag('driver_client','BG_TASK_GPS_RECEIVED',v_drv,NULL,'background','diag_iso_test',now(),s,true,true,NULL,NULL,NULL,NULL,NULL,'DURABLE_LATCH',true,NULL,'{}'::jsonb))
    INTO n_old_client FROM generate_series(1,100) s;
  -- pre-OTA client ACCEPTED rows that echo the backend reason into rpc_error_code
  -- (driverPresenceAdapter: rpcErrorCode = reasonCode) → still healthy → 1 in 20
  SELECT count(public.record_driver_location_publish_diag('driver_client','BG_RPC_PRESENCE_OK',v_drv,NULL,'background','diag_iso_test',now(),s,true,true,true,'accepted',true,false,false,'DURABLE_LATCH',true,'NO_ACTIVE_TRIP','{"backend_reason_code":"NO_ACTIVE_TRIP"}'::jsonb))
    INTO n_echo_ok FROM generate_series(1,100) s;
  -- but a REJECTED row with the same echoed code is a problem → always kept
  SELECT count(public.record_driver_location_publish_diag('driver_client','BG_RPC_PRESENCE_REJECTED',v_drv,NULL,'background','diag_iso_test',now(),s,true,true,true,'rejected',false,false,false,'DURABLE_LATCH',true,'PRESENCE_REJECTED','{}'::jsonb))
    INTO n_echo_rejected FROM generate_series(1,20) s;
  -- no sequence → random ~5 % (bounded: 0..60 of 400 at p<1e-9)
  SELECT count(public.record_driver_location_publish_diag('rpc','NO_ACTIVE_TRIP',v_drv,NULL,'foreground','diag_iso_test',now(),NULL,true,false,true,'accepted',true,false,false,'RPC',NULL,NULL,'{}'::jsonb))
    INTO n_noseq FROM generate_series(1,400) s;
  -- customer rows untouched
  SELECT count(public.record_driver_location_publish_diag('customer_client','DIAG_ISO_CUSTOMER_OK',NULL,NULL,'foreground','diag_iso_test',now(),s,NULL,NULL,NULL,'accepted',NULL,NULL,NULL,NULL,NULL,NULL,'{}'::jsonb))
    INTO n_customer FROM generate_series(1,20) s;

  DELETE FROM public.driver_location_publish_diagnostics WHERE source = 'diag_iso_test';

  RAISE NOTICE 'rpc_ok=% rejected=% failed=% client_sampled=% old_client=% echo_ok=% echo_rejected=% noseq=% customer=%',
    n_rpc_ok, n_rejected, n_failed, n_client_sampled, n_old_client, n_echo_ok, n_echo_rejected, n_noseq, n_customer;
  IF n_rpc_ok <> 5 THEN RAISE EXCEPTION 'FAIL healthy rpc rows kept=% (expected 5 of 100)', n_rpc_ok; END IF;
  IF n_rejected <> 20 THEN RAISE EXCEPTION 'FAIL rejected rows kept=% (expected 20)', n_rejected; END IF;
  IF n_failed <> 20 THEN RAISE EXCEPTION 'FAIL failed rows kept=% (expected 20)', n_failed; END IF;
  IF n_client_sampled <> 20 THEN RAISE EXCEPTION 'FAIL client-sampled rows kept=% (expected 20)', n_client_sampled; END IF;
  IF n_old_client <> 5 THEN RAISE EXCEPTION 'FAIL pre-OTA healthy rows kept=% (expected 5 of 100)', n_old_client; END IF;
  IF n_echo_ok <> 5 THEN RAISE EXCEPTION 'FAIL accepted rows with echoed rpc_error_code kept=% (expected 5 of 100)', n_echo_ok; END IF;
  IF n_echo_rejected <> 20 THEN RAISE EXCEPTION 'FAIL rejected rows with rpc_error_code kept=% (expected 20)', n_echo_rejected; END IF;
  IF n_noseq > 60 THEN RAISE EXCEPTION 'FAIL no-sequence healthy rows kept=% of 400 (expected ~20)', n_noseq; END IF;
  IF n_customer <> 20 THEN RAISE EXCEPTION 'FAIL customer rows kept=% (expected 20, untouched)', n_customer; END IF;
  RAISE NOTICE 'RESULT: PASS';
END $$;
