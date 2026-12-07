-- WhatsApp continuation token issuance records (SEC-2026-12-07-01, directive 2026-12-07 11:44 §2).
-- NOT APPLIED to production yet — ships with feat/whatsapp-continuation-token-v2 after review.
--
-- Every v2 token minted by whatsapp-webhook / create-guest-payment-intent / guest-trip-status is recorded
-- here by jti. Consumers that need more than "exact stored token" capability (phone verification for
-- booking under an existing account, out-of-area WhatsApp notification) require a matching, unrevoked,
-- unexpired row. Selective invalidation = revoke by jti / wa_id / trip_id. Supersession = newest webhook
-- book link wins. bound_customer_id gives identity binding (first phoneVerified use pins the customer).

CREATE TABLE IF NOT EXISTS public.whatsapp_continuation_tokens (
  jti text PRIMARY KEY CHECK (jti ~ '^[0-9a-f]{32}$'),
  kid text NOT NULL CHECK (kid ~ '^[0-9a-f]{8}$'),
  purpose text NOT NULL CHECK (purpose IN ('book', 'track')),
  wa_id text NOT NULL CHECK (wa_id ~ '^[0-9]{6,20}$'),
  trip_id uuid NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '6 hours 1 minute'),
  issued_by text NOT NULL,
  basis text NOT NULL CHECK (basis IN ('inbound_whatsapp_message', 'website_phone_entry', 'derived_from_verified_token')),
  revoked_at timestamptz NULL,
  revoked_reason text NULL,
  superseded_at timestamptz NULL,
  bound_customer_id uuid NULL,
  use_count integer NOT NULL DEFAULT 0,
  last_used_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_continuation_tokens_wa_purpose_idx
  ON public.whatsapp_continuation_tokens (wa_id, purpose, issued_at DESC);
CREATE INDEX IF NOT EXISTS whatsapp_continuation_tokens_trip_idx
  ON public.whatsapp_continuation_tokens (trip_id) WHERE trip_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS whatsapp_continuation_tokens_expires_idx
  ON public.whatsapp_continuation_tokens (expires_at);

ALTER TABLE public.whatsapp_continuation_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_continuation_tokens FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.whatsapp_continuation_tokens TO service_role;
-- Supabase default privileges grant service_role ALL; strip the destructive/structural ones explicitly so the
-- only delete path is the SECURITY DEFINER purge function (TRUNCATE would bypass the row guard).
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.whatsapp_continuation_tokens FROM service_role;

-- Immutable identity columns: a row may only gain revoked/superseded/bound/use fields.
CREATE OR REPLACE FUNCTION public.whatsapp_continuation_tokens_guard()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Only the retention function may delete (it sets a transaction-local GUC; no ACCESS EXCLUSIVE lock needed).
    IF current_setting('onecab.whatsapp_continuation_purge', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'whatsapp_continuation_tokens rows are never deleted (use the retention job)';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.jti <> OLD.jti OR NEW.kid <> OLD.kid OR NEW.purpose <> OLD.purpose OR NEW.wa_id <> OLD.wa_id
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id OR NEW.issued_at <> OLD.issued_at OR NEW.expires_at <> OLD.expires_at
     OR NEW.issued_by <> OLD.issued_by OR NEW.basis <> OLD.basis THEN
    RAISE EXCEPTION 'whatsapp_continuation_tokens identity columns are immutable';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'revocation is permanent';
  END IF;
  IF OLD.bound_customer_id IS NOT NULL AND NEW.bound_customer_id IS DISTINCT FROM OLD.bound_customer_id THEN
    RAISE EXCEPTION 'bound_customer_id is write-once';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS whatsapp_continuation_tokens_guard ON public.whatsapp_continuation_tokens;
CREATE TRIGGER whatsapp_continuation_tokens_guard
  BEFORE UPDATE OR DELETE ON public.whatsapp_continuation_tokens
  FOR EACH ROW EXECUTE FUNCTION public.whatsapp_continuation_tokens_guard();

-- Observability: count uses without racing on the row.
CREATE OR REPLACE FUNCTION public.whatsapp_continuation_touch(p_jti text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO 'public' AS $fn$
  UPDATE public.whatsapp_continuation_tokens
     SET use_count = use_count + 1, last_used_at = now()
   WHERE jti = p_jti;
$fn$;
REVOKE ALL ON FUNCTION public.whatsapp_continuation_touch(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_continuation_touch(text) TO service_role;

-- Retention: rows whose token expired more than p_keep ago (default 30 days — long enough for incident
-- reconstruction beyond the provider's 7-day log retention, short enough to limit personal-data retention of
-- wa_id). The purge is the ONLY delete path; it opens the guard with a transaction-local GUC (no table lock).
CREATE OR REPLACE FUNCTION public.whatsapp_continuation_tokens_purge(p_keep interval DEFAULT interval '30 days')
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
DECLARE v_n integer;
BEGIN
  IF p_keep < interval '7 days' THEN
    RAISE EXCEPTION 'whatsapp_continuation_tokens_purge: p_keep must be at least 7 days';
  END IF;
  PERFORM set_config('onecab.whatsapp_continuation_purge', 'on', true);
  DELETE FROM public.whatsapp_continuation_tokens WHERE expires_at < now() - p_keep;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('onecab.whatsapp_continuation_purge', 'off', true);
  RETURN v_n;
END;
$fn$;
REVOKE ALL ON FUNCTION public.whatsapp_continuation_tokens_purge(interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_continuation_tokens_purge(interval) TO service_role;

-- Daily retention job (after the 03:00 UTC ops cleanup; separate job so ops_cleanup_old_data is untouched).
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'whatsapp-continuation-tokens-purge-daily';
    PERFORM cron.schedule('whatsapp-continuation-tokens-purge-daily', '10 3 * * *',
      $cron$SELECT public.whatsapp_continuation_tokens_purge(interval '30 days');$cron$);
  END IF;
END
$do$;

COMMENT ON TABLE public.whatsapp_continuation_tokens IS
  'Authoritative issuance records for WhatsApp continuation tokens (SEC-2026-12-07-01). Service-role only; RLS enabled with no policies (no anon/authenticated access). Identity columns immutable; revocation permanent; bound_customer_id write-once; deletes only via whatsapp_continuation_tokens_purge (30-day retention after expiry).';
