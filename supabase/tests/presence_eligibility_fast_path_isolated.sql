-- ============================================================================
-- Presence location eligibility fast path  —  behavioural verification (LOCAL DB ONLY)
--   migration under test: 20270310170000_presence_location_eligibility_fast_path.sql
--
--   bash supabase/tests/presence_eligibility_fast_path_isolated.sh
--
-- Runs in AUTOCOMMIT (function-call statistics only flush at transaction end).
-- Uses one pre-existing, fully eligible local driver (assert OK) and restores
-- every row it touches (drivers / driver_presence / documents / vehicles).
-- psql variables: -v driver_id=<uuid>  (runner resolves it)
-- ============================================================================
\set ON_ERROR_STOP on
\set QUIET on

SET track_functions = 'pl';
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);
SELECT set_config('request.jwt.claim.role', 'service_role', false);

CREATE SCHEMA IF NOT EXISTS pef_iso;
CREATE TABLE IF NOT EXISTS pef_iso.verdict (
  seq bigserial PRIMARY KEY, check_name text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('PASS','FAIL','INFO')), evidence text
);
CREATE TABLE IF NOT EXISTS pef_iso.kv (k text PRIMARY KEY, v text);
TRUNCATE pef_iso.verdict, pef_iso.kv;

INSERT INTO pef_iso.kv VALUES ('driver_id', :'driver_id');

CREATE OR REPLACE FUNCTION pef_iso.calls(p_fn text) RETURNS bigint LANGUAGE sql AS $$
  SELECT pg_stat_clear_snapshot();
  SELECT COALESCE((SELECT calls FROM pg_stat_user_functions WHERE schemaname='public' AND funcname = p_fn), 0);
$$;

CREATE OR REPLACE FUNCTION pef_iso.check(p_name text, p_ok boolean, p_evidence text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO pef_iso.verdict(check_name, verdict, evidence)
  VALUES (p_name, CASE WHEN p_ok THEN 'PASS' ELSE 'FAIL' END, p_evidence);
$$;

CREATE OR REPLACE FUNCTION pef_iso.drv() RETURNS uuid LANGUAGE sql AS $$ SELECT v::uuid FROM pef_iso.kv WHERE k='driver_id' $$;

-- Sample publisher: unique timestamps / coordinates every call (never duplicate-rejected).
CREATE OR REPLACE FUNCTION pef_iso.sample(p_seq bigint) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  v := public.submit_driver_location_sample(
    p_driver_id => pef_iso.drv(),
    p_lat => 52.04 + p_seq * 0.00011,
    p_lng => -0.75 + p_seq * 0.00007,
    p_gps_recorded_at => now(),
    p_accuracy => 8, p_heading => 90, p_speed => 6,
    p_app_state => 'foreground', p_platform => 'android', p_source => 'foreground_gps',
    p_location_sequence => p_seq
  );
  RETURN v;
END $$;

-- Flush own backend stats at the next transaction end (PG15+).
CREATE OR REPLACE FUNCTION pef_iso.flush() RETURNS void LANGUAGE sql AS $$ SELECT pg_stat_force_next_flush() $$;

-- ---------------------------------------------------------------------------
-- 0. Preconditions
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_code text; v_col boolean;
BEGIN
  IF to_regprocedure('public.evaluate_presence_online_eligibility(public.drivers,date,date)') IS NULL THEN
    RAISE EXCEPTION 'BLOCKER: evaluate_presence_online_eligibility missing (apply 20270310170000)';
  END IF;
  SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='driver_presence' AND column_name='eligibility_revalidated_on') INTO v_col;
  IF NOT v_col THEN RAISE EXCEPTION 'BLOCKER: driver_presence.eligibility_revalidated_on missing'; END IF;
  v_code := public.assert_driver_presence_online_eligible(pef_iso.drv()) ->> 'code';
  IF v_code IS DISTINCT FROM 'OK' THEN
    RAISE EXCEPTION 'BLOCKER: test driver % not fully eligible (%)', pef_iso.drv(), v_code;
  END IF;
END $$;

-- Snapshot state to restore.
INSERT INTO pef_iso.kv
SELECT 'drv_json', to_jsonb(d) #>> '{}' FROM (SELECT driver_online_intent, is_online, online_since, documents_approved, onboarding_complete, service_area_id FROM public.drivers WHERE id = pef_iso.drv()) d;
INSERT INTO pef_iso.kv
SELECT 'presence_existed', (EXISTS (SELECT 1 FROM public.driver_presence WHERE driver_id = pef_iso.drv()))::text;

-- Baseline: online intent, revalidation stamp cleared, presence online.
BEGIN;
SELECT public.allow_driver_availability_write();
UPDATE public.drivers SET driver_online_intent = true, is_online = false, online_since = now() WHERE id = pef_iso.drv();
COMMIT;
INSERT INTO public.driver_presence (driver_id, status, presence_health, updated_at)
VALUES (pef_iso.drv(), 'online', 'degraded', now())
ON CONFLICT (driver_id) DO UPDATE SET status='online', presence_health='degraded', offline_reason=NULL,
  eligibility_revalidated_on = NULL, last_gps_recorded_at = NULL, location_sequence = NULL, lat = NULL, lng = NULL, last_location_at = NULL;
UPDATE public.driver_presence SET eligibility_revalidated_on = NULL WHERE driver_id = pef_iso.drv();
SELECT pef_iso.flush();

-- ---------------------------------------------------------------------------
-- 1. First sample of the day → exactly ONE full document evaluation, zero
--    legacy assert calls, stamp = London today, is_online = true.
-- ---------------------------------------------------------------------------
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_doc_0', pef_iso.calls('get_driver_document_eligibility_internal')::text),
                              ('c_assert_0', pef_iso.calls('assert_driver_presence_online_eligible')::text),
                              ('c_eval_0', pef_iso.calls('evaluate_presence_online_eligibility')::text);
INSERT INTO pef_iso.kv VALUES ('r1', pef_iso.sample(1001)::text);
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE v_doc bigint; v_assert bigint; v_eval bigint; v_r jsonb; v_online boolean; v_stamp date; v_today date;
BEGIN
  v_doc := pef_iso.calls('get_driver_document_eligibility_internal') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_doc_0');
  v_assert := pef_iso.calls('assert_driver_presence_online_eligible') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_assert_0');
  v_eval := pef_iso.calls('evaluate_presence_online_eligibility') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_eval_0');
  v_r := (SELECT v::jsonb FROM pef_iso.kv WHERE k='r1');
  SELECT is_online INTO v_online FROM public.drivers WHERE id = pef_iso.drv();
  SELECT eligibility_revalidated_on INTO v_stamp FROM public.driver_presence WHERE driver_id = pef_iso.drv();
  v_today := public.driver_compliance_today_london();
  PERFORM pef_iso.check('S1 sample accepted', (v_r->>'presence_updated')::boolean, v_r->>'reason_code');
  PERFORM pef_iso.check('S1 exactly one full document evaluation', v_doc = 1, 'get_driver_document_eligibility_internal calls=' || v_doc);
  PERFORM pef_iso.check('S1 legacy full assert not called by presence path', v_assert = 0, 'assert_driver_presence_online_eligible calls=' || v_assert);
  PERFORM pef_iso.check('S1 single evaluator call (trigger + follow-up UPDATE skipped)', v_eval = 1, 'evaluate calls=' || v_eval);
  PERFORM pef_iso.check('S1 is_online true', v_online = true, 'is_online=' || v_online);
  PERFORM pef_iso.check('S1 revalidation stamped London today', v_stamp = v_today, 'stamp=' || COALESCE(v_stamp::text,'null') || ' today=' || v_today);
END $$;

-- ---------------------------------------------------------------------------
-- 2. Second sample same day → ZERO document evaluations, still online.
--    Heartbeat ping → zero as well.
-- ---------------------------------------------------------------------------
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_doc_1', pef_iso.calls('get_driver_document_eligibility_internal')::text),
                              ('c_assert_1', pef_iso.calls('assert_driver_presence_online_eligible')::text);
INSERT INTO pef_iso.kv VALUES ('r2', pef_iso.sample(1002)::text);
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('r3', pef_iso.sample(1003)::text);
SELECT pef_iso.flush();
SELECT 1;
SELECT pg_sleep(2.1); -- clear the <2 s pure-heartbeat throttle
SELECT (public.driver_heartbeat_ping(p_driver_id => pef_iso.drv(), p_app_state => 'background', p_platform => 'android')).status;
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE v_doc bigint; v_assert bigint; v_online boolean; v_r2 jsonb; v_r3 jsonb;
BEGIN
  v_doc := pef_iso.calls('get_driver_document_eligibility_internal') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_doc_1');
  v_assert := pef_iso.calls('assert_driver_presence_online_eligible') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_assert_1');
  v_r2 := (SELECT v::jsonb FROM pef_iso.kv WHERE k='r2'); v_r3 := (SELECT v::jsonb FROM pef_iso.kv WHERE k='r3');
  SELECT is_online INTO v_online FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S2 same-day samples accepted', (v_r2->>'presence_updated')::boolean AND (v_r3->>'presence_updated')::boolean, (v_r2->>'reason_code') || ',' || (v_r3->>'reason_code'));
  PERFORM pef_iso.check('S2 zero document evaluations for 2 samples + 1 heartbeat', v_doc = 0, 'doc calls=' || v_doc);
  PERFORM pef_iso.check('S2 zero legacy asserts', v_assert = 0, 'assert calls=' || v_assert);
  PERFORM pef_iso.check('S2 still online', v_online = true, 'is_online=' || v_online);
END $$;

-- ---------------------------------------------------------------------------
-- 3. Stale cache → self-heal on the first sample of a new London day.
--    Simulate: a required document expired but the documents trigger did not
--    run (trigger disabled = "expiry crossed midnight before the 00:05 cron").
-- ---------------------------------------------------------------------------
ALTER TABLE public.documents DISABLE TRIGGER update_driver_docs_status;
INSERT INTO pef_iso.kv
SELECT 'doc_id', d.id::text FROM public.documents d
 WHERE d.driver_id = pef_iso.drv() AND d.document_type = 'driving_licence' AND COALESCE(d.is_current, true) AND d.status = 'approved'
 ORDER BY d.updated_at DESC LIMIT 1;
INSERT INTO pef_iso.kv SELECT 'doc_expiry', expiry_date::text FROM public.documents WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='doc_id');
ALTER TABLE public.documents DISABLE TRIGGER trg_enforce_document_lock;
ALTER TABLE public.documents DISABLE TRIGGER trg_guard_driver_document_writes;
UPDATE public.documents SET expiry_date = public.driver_compliance_today_london() - 1 WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='doc_id');
ALTER TABLE public.documents ENABLE TRIGGER trg_enforce_document_lock;
ALTER TABLE public.documents ENABLE TRIGGER trg_guard_driver_document_writes;
ALTER TABLE public.documents ENABLE TRIGGER update_driver_docs_status;

-- 3a. Same London day: the trusted flag is still true → sample stays cheap and
--     online (the real event path — documents trigger — is what flips it).
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_doc_2', pef_iso.calls('get_driver_document_eligibility_internal')::text);
INSERT INTO pef_iso.kv VALUES ('r4', pef_iso.sample(1004)::text);
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE v_doc bigint; v_online boolean;
BEGIN
  v_doc := pef_iso.calls('get_driver_document_eligibility_internal') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_doc_2');
  SELECT is_online INTO v_online FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S3a same-day sample trusts trigger-maintained flag (no full check)', v_doc = 0 AND v_online = true, 'doc calls=' || v_doc || ' is_online=' || v_online);
END $$;

-- 3b. New London day (stamp = yesterday) → full check → divergence → recalc →
--     documents_approved=false, forced offline, intent cleared.
UPDATE public.driver_presence SET eligibility_revalidated_on = public.driver_compliance_today_london() - 1 WHERE driver_id = pef_iso.drv();
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_doc_3', pef_iso.calls('get_driver_document_eligibility_internal')::text);
INSERT INTO pef_iso.kv VALUES ('r5', pef_iso.sample(1005)::text);
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE v_doc bigint; d public.drivers%ROWTYPE; p public.driver_presence%ROWTYPE; v_r jsonb;
BEGIN
  v_doc := pef_iso.calls('get_driver_document_eligibility_internal') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_doc_3');
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  SELECT * INTO p FROM public.driver_presence WHERE driver_id = pef_iso.drv();
  v_r := (SELECT v::jsonb FROM pef_iso.kv WHERE k='r5');
  PERFORM pef_iso.check('S3b new-day sample ran the full check', v_doc >= 1, 'doc calls=' || v_doc);
  PERFORM pef_iso.check('S3b stale documents_approved self-healed to false', d.documents_approved = false, 'documents_approved=' || d.documents_approved);
  PERFORM pef_iso.check('S3b driver forced offline (is_online=false, intent=false)', d.is_online = false AND COALESCE(d.driver_online_intent,false) = false, 'is_online=' || d.is_online || ' intent=' || COALESCE(d.driver_online_intent,false));
  -- enforce_online_eligibility (BEFORE UPDATE drivers) clears intent/is_online on
  -- the documents_approved flip; presence status is then repaired by the sweep.
  PERFORM public.expire_stale_drivers(60);
  SELECT * INTO p FROM public.driver_presence WHERE driver_id = pef_iso.drv();
  PERFORM pef_iso.check('S3b sweep repairs presence to offline', p.status = 'offline' AND p.presence_health = 'offline', 'status=' || p.status || ' health=' || p.presence_health);
END $$;

-- 3c. Offline driver's samples spend NO eligibility evaluation at all.
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_doc_4', pef_iso.calls('get_driver_document_eligibility_internal')::text),
                              ('c_eval_4', pef_iso.calls('evaluate_presence_online_eligibility')::text);
INSERT INTO pef_iso.kv VALUES ('r6', pef_iso.sample(1006)::text);
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE v_doc bigint; v_eval bigint; v_online boolean;
BEGIN
  v_doc := pef_iso.calls('get_driver_document_eligibility_internal') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_doc_4');
  v_eval := pef_iso.calls('evaluate_presence_online_eligibility') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_eval_4');
  SELECT is_online INTO v_online FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S3c no-intent sample: zero evaluations, stays offline', v_doc = 0 AND v_eval = 0 AND v_online = false, 'doc=' || v_doc || ' eval=' || v_eval || ' is_online=' || v_online);
END $$;

-- Restore the document (trigger ON → recalculates documents_approved=true).
ALTER TABLE public.documents DISABLE TRIGGER trg_enforce_document_lock;
ALTER TABLE public.documents DISABLE TRIGGER trg_guard_driver_document_writes;
UPDATE public.documents SET expiry_date = (SELECT v::date FROM pef_iso.kv WHERE k='doc_expiry') WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='doc_id');
ALTER TABLE public.documents ENABLE TRIGGER trg_enforce_document_lock;
ALTER TABLE public.documents ENABLE TRIGGER trg_guard_driver_document_writes;
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S3d documents trigger restores documents_approved=true immediately', d.documents_approved = true, 'documents_approved=' || d.documents_approved);
END $$;

-- ---------------------------------------------------------------------------
-- 4. Write-time guard: a sample can never restore online for an intent-false
--    driver even when the status column says online.
-- ---------------------------------------------------------------------------
BEGIN;
SELECT public.allow_driver_availability_write();
UPDATE public.drivers SET driver_online_intent = false, is_online = false WHERE id = pef_iso.drv();
COMMIT;
UPDATE public.driver_presence SET status = 'online', presence_health = 'healthy', offline_reason = NULL WHERE driver_id = pef_iso.drv();
INSERT INTO pef_iso.kv VALUES ('r7', pef_iso.sample(1007)::text);
DO $$
DECLARE d public.drivers%ROWTYPE; v_r jsonb;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  v_r := (SELECT v::jsonb FROM pef_iso.kv WHERE k='r7');
  PERFORM pef_iso.check('S4 intent=false sample accepted for location but is_online stays false', (v_r->>'presence_updated')::boolean AND d.is_online = false, 'presence_updated=' || (v_r->>'presence_updated') || ' is_online=' || d.is_online);
END $$;

-- ---------------------------------------------------------------------------
-- 5. Vehicle change → documents_approved recalculated immediately (new trigger).
-- ---------------------------------------------------------------------------
INSERT INTO pef_iso.kv SELECT 'veh_id', public.resolve_current_vehicle_id(pef_iso.drv())::text;
INSERT INTO pef_iso.kv SELECT 'veh_status', operational_status FROM public.vehicles WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='veh_id');
UPDATE public.vehicles SET operational_status = 'archived' WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='veh_id');
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S5 archiving current vehicle recalculates documents_approved (vehicle-scoped docs)', d.documents_approved = public.check_driver_documents_approved(d.id) AND d.documents_approved = false, 'documents_approved=' || d.documents_approved);
END $$;
UPDATE public.vehicles SET operational_status = (SELECT v FROM pef_iso.kv WHERE k='veh_status') WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='veh_id');
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S5 restoring vehicle recalculates documents_approved=true', d.documents_approved = true, 'documents_approved=' || d.documents_approved);
END $$;

-- ---------------------------------------------------------------------------
-- 6. Legacy writers of driver_presence still get the authoritative trigger sync
--    (owner GUC is transaction-local and cleared by the RPC).
-- ---------------------------------------------------------------------------
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_assert_6', pef_iso.calls('assert_driver_presence_online_eligible')::text);
UPDATE public.driver_presence SET updated_at = now() WHERE driver_id = pef_iso.drv();
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE v_assert bigint;
BEGIN
  v_assert := pef_iso.calls('assert_driver_presence_online_eligible') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_assert_6');
  PERFORM pef_iso.check('S6 direct driver_presence write still runs the authoritative trigger assert', v_assert = 1, 'assert calls=' || v_assert);
  PERFORM pef_iso.check('S6 owner GUC not leaked into session', COALESCE(current_setting('onecab.presence_sync_owner', true), '') = '', 'guc=' || COALESCE(current_setting('onecab.presence_sync_owner', true), ''));
END $$;

-- ---------------------------------------------------------------------------
-- 7. Exact expiry deadline (documents trigger LIVE — the Admin / data path).
--    SSOT: expiry_date < London today ⇒ expired; expiry_date = today still valid.
-- ---------------------------------------------------------------------------
BEGIN;
SELECT public.allow_driver_availability_write();
UPDATE public.drivers SET driver_online_intent = true, is_online = true, online_since = now() WHERE id = pef_iso.drv();
COMMIT;
UPDATE public.driver_presence SET status='online', presence_health='healthy', offline_reason=NULL,
  eligibility_revalidated_on = public.driver_compliance_today_london() WHERE driver_id = pef_iso.drv();
ALTER TABLE public.documents DISABLE TRIGGER trg_enforce_document_lock;
ALTER TABLE public.documents DISABLE TRIGGER trg_guard_driver_document_writes;
-- 7a. expiry = today → still valid, driver stays online, no forced offline
UPDATE public.documents SET expiry_date = public.driver_compliance_today_london() WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='doc_id');
INSERT INTO pef_iso.kv VALUES ('r8', pef_iso.sample(1008)::text);
DO $$
DECLARE d public.drivers%ROWTYPE; v_r jsonb;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  v_r := (SELECT v::jsonb FROM pef_iso.kv WHERE k='r8');
  PERFORM pef_iso.check('S7a expiry_date = London today is still valid (documents_approved=true, online)', d.documents_approved = true AND d.is_online = true AND (v_r->>'presence_updated')::boolean, 'documents_approved=' || d.documents_approved || ' is_online=' || d.is_online);
END $$;
-- 7b. expiry = yesterday with trigger live → immediate documents_approved=false + forced offline
UPDATE public.documents SET expiry_date = public.driver_compliance_today_london() - 1 WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='doc_id');
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S7b expiry_date < London today flips documents_approved=false and forces offline immediately', d.documents_approved = false AND d.is_online = false AND COALESCE(d.driver_online_intent,false) = false, 'documents_approved=' || d.documents_approved || ' is_online=' || d.is_online || ' intent=' || COALESCE(d.driver_online_intent,false));
END $$;
-- 7c. a sample after the flip cannot restore online (cache false → full check → ineligible)
UPDATE public.driver_presence SET status='online', presence_health='healthy', offline_reason=NULL WHERE driver_id = pef_iso.drv();
INSERT INTO pef_iso.kv VALUES ('r9', pef_iso.sample(1009)::text);
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S7c sample after expiry cannot restore is_online', d.is_online = false, 'is_online=' || d.is_online);
END $$;
UPDATE public.documents SET expiry_date = (SELECT v::date FROM pef_iso.kv WHERE k='doc_expiry') WHERE id = (SELECT v::uuid FROM pef_iso.kv WHERE k='doc_id');
ALTER TABLE public.documents ENABLE TRIGGER trg_enforce_document_lock;
ALTER TABLE public.documents ENABLE TRIGGER trg_guard_driver_document_writes;
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S7d document restored → documents_approved=true', d.documents_approved = true, 'documents_approved=' || d.documents_approved);
END $$;

-- ---------------------------------------------------------------------------
-- 8. Admin suspension (approval_status) — static gate on every sample, no
--    document check involved; cache value is irrelevant.
-- ---------------------------------------------------------------------------
BEGIN;
SELECT public.allow_driver_availability_write();
UPDATE public.drivers SET driver_online_intent = true, is_online = true, online_since = now() WHERE id = pef_iso.drv();
COMMIT;
UPDATE public.driver_presence SET status='online', presence_health='healthy', offline_reason=NULL,
  eligibility_revalidated_on = public.driver_compliance_today_london() WHERE driver_id = pef_iso.drv();
INSERT INTO pef_iso.kv SELECT 'approval_status', approval_status FROM public.drivers WHERE id = pef_iso.drv();
BEGIN;
SELECT public.allow_driver_availability_write();
UPDATE public.drivers SET approval_status = 'suspended' WHERE id = pef_iso.drv();
COMMIT;
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S8a suspension forces is_online=false immediately (enforce_online_eligibility)', d.is_online = false, 'is_online=' || d.is_online || ' intent=' || COALESCE(d.driver_online_intent,false));
END $$;
-- force the worst case: intent/online columns re-asserted while suspended, presence says online, cache says approved
UPDATE public.driver_presence SET status='online', presence_health='healthy', offline_reason=NULL WHERE driver_id = pef_iso.drv();
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_doc_8', pef_iso.calls('get_driver_document_eligibility_internal')::text);
INSERT INTO pef_iso.kv VALUES ('r10', pef_iso.sample(1010)::text);
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE d public.drivers%ROWTYPE; v_doc bigint; v_r jsonb;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  v_doc := pef_iso.calls('get_driver_document_eligibility_internal') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_doc_8');
  v_r := (SELECT v::jsonb FROM pef_iso.kv WHERE k='r10');
  PERFORM pef_iso.check('S8b suspended driver sample: is_online stays false, documents_approved cache irrelevant', d.is_online = false AND d.documents_approved = true, 'is_online=' || d.is_online || ' documents_approved=' || d.documents_approved || ' presence_updated=' || (v_r->>'presence_updated'));
  PERFORM pef_iso.check('S8c suspended driver sample spends zero document evaluations', v_doc = 0, 'doc calls=' || v_doc);
END $$;
BEGIN;
SELECT public.allow_driver_availability_write();
UPDATE public.drivers SET approval_status = (SELECT v FROM pef_iso.kv WHERE k='approval_status') WHERE id = pef_iso.drv();
COMMIT;

-- ---------------------------------------------------------------------------
-- 9. Service-area change → documents_approved recalculated immediately (new
--    trigger), cache equals the authoritative SSOT after the change and after
--    restore.
-- ---------------------------------------------------------------------------
SELECT pef_iso.flush();
SELECT 1;
INSERT INTO pef_iso.kv VALUES ('c_recalc_9', pef_iso.calls('recalculate_driver_documents_approved_internal')::text);
INSERT INTO pef_iso.kv SELECT 'sa_other', id::text FROM public.service_areas WHERE id <> (SELECT service_area_id FROM public.drivers WHERE id = pef_iso.drv()) ORDER BY name LIMIT 1;
UPDATE public.drivers SET service_area_id = COALESCE((SELECT v::uuid FROM pef_iso.kv WHERE k='sa_other'), service_area_id) WHERE id = pef_iso.drv();
SELECT pef_iso.flush();
SELECT 1;
DO $$
DECLARE d public.drivers%ROWTYPE; v_recalc bigint;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  v_recalc := pef_iso.calls('recalculate_driver_documents_approved_internal') - (SELECT v::bigint FROM pef_iso.kv WHERE k='c_recalc_9');
  PERFORM pef_iso.check('S9a service-area change triggers recalculation', v_recalc >= 1, 'recalc calls=' || v_recalc || ' sa_other=' || COALESCE((SELECT v FROM pef_iso.kv WHERE k='sa_other'),'(none; same-area update)'));
  PERFORM pef_iso.check('S9b cache equals authoritative check after service-area change', d.documents_approved = public.check_driver_documents_approved(d.id), 'documents_approved=' || d.documents_approved || ' ssot=' || public.check_driver_documents_approved(d.id));
END $$;
UPDATE public.drivers SET service_area_id = ((SELECT v FROM pef_iso.kv WHERE k='drv_json')::jsonb->>'service_area_id')::uuid WHERE id = pef_iso.drv();
DO $$
DECLARE d public.drivers%ROWTYPE;
BEGIN
  SELECT * INTO d FROM public.drivers WHERE id = pef_iso.drv();
  PERFORM pef_iso.check('S9c service-area restore → cache equals SSOT (true)', d.documents_approved = public.check_driver_documents_approved(d.id) AND d.documents_approved = true, 'documents_approved=' || d.documents_approved);
END $$;

-- ---------------------------------------------------------------------------
-- Restore driver state (baseline before this script).
-- ---------------------------------------------------------------------------
BEGIN;
SELECT public.allow_driver_availability_write();
UPDATE public.drivers d SET
  driver_online_intent = (j->>'driver_online_intent')::boolean,
  is_online = (j->>'is_online')::boolean,
  online_since = (j->>'online_since')::timestamptz
FROM (SELECT (SELECT v FROM pef_iso.kv WHERE k='drv_json')::jsonb j) s
WHERE d.id = pef_iso.drv();
COMMIT;
UPDATE public.driver_presence SET eligibility_revalidated_on = NULL WHERE driver_id = pef_iso.drv();
DELETE FROM public.driver_presence WHERE driver_id = pef_iso.drv() AND (SELECT v FROM pef_iso.kv WHERE k='presence_existed') = 'false';

\set QUIET off
SELECT verdict, check_name, evidence FROM pef_iso.verdict ORDER BY seq;
SELECT count(*) FILTER (WHERE verdict='FAIL') AS fails, count(*) FILTER (WHERE verdict='PASS') AS passes FROM pef_iso.verdict;
