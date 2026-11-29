-- #CUST-PAY-1 — allow AUTHORISED → cancelled when the SAME UPDATE sets
-- provider_state to a terminal-negative provider outcome (CANCELLED/FAILED/…).
-- Naive client cancel of an AUTHORISED/COMPLETED hold (status→cancelled while
-- provider_state remains AUTHORISED/COMPLETED) remains blocked.
--
-- Identity: 20270305310000_cust_pay1_allow_provider_authorised_cancel
-- Replaces body of public.prevent_authorised_session_client_cancel() from
-- 20260716160506_2450eb67-07dd-4be6-b171-5e3a23ed1d51.

CREATE OR REPLACE FUNCTION public.prevent_authorised_session_client_cancel()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.status::text = 'cancelled'
     AND OLD.status::text IS DISTINCT FROM NEW.status::text
     AND UPPER(COALESCE(OLD.provider_state, '')) IN ('AUTHORISED','AUTHORIZED','COMPLETED')
     AND UPPER(COALESCE(NEW.provider_state, '')) NOT IN (
       'CANCELLED','CANCELED','FAILED','DECLINED','EXPIRED'
     ) THEN
    RAISE EXCEPTION 'PAYMENT_GATE_NOT_SATISFIED: cannot client-cancel provider-authorised session %', OLD.id USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$function$;
