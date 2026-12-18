-- Atomic campaign offer redemption for CTAP / booking paths.
-- Ledger-idempotent on (offer_id, trip_id); enforces total_usage_limit under row lock.
-- Forward-only. Does not rewrite historical trips or redemptions.

CREATE UNIQUE INDEX IF NOT EXISTS idx_offer_redemptions_offer_trip_unique
  ON public.offer_redemptions (offer_id, trip_id)
  WHERE trip_id IS NOT NULL AND status = 'applied';

CREATE OR REPLACE FUNCTION public.consume_offer_for_trip(
  p_offer_id uuid,
  p_trip_id uuid,
  p_customer_id uuid,
  p_user_id uuid,
  p_service_area_id uuid,
  p_discount_pence integer,
  p_original_fare_pence integer,
  p_final_fare_pence integer,
  p_currency text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_offer public.offers%ROWTYPE;
  v_discount integer := GREATEST(0, COALESCE(p_discount_pence, 0));
  v_original integer := GREATEST(0, COALESCE(p_original_fare_pence, 0));
  v_final integer := GREATEST(0, COALESCE(p_final_fare_pence, 0));
BEGIN
  IF p_offer_id IS NULL OR p_trip_id IS NULL THEN
    RETURN false;
  END IF;

  -- Idempotent: same offer+trip already applied.
  IF EXISTS (
    SELECT 1 FROM public.offer_redemptions r
    WHERE r.offer_id = p_offer_id
      AND r.trip_id = p_trip_id
      AND r.status = 'applied'
  ) THEN
    RETURN true;
  END IF;

  SELECT * INTO v_offer
  FROM public.offers o
  WHERE o.id = p_offer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF NOT v_offer.is_enabled OR v_offer.status <> 'active' THEN
    RETURN false;
  END IF;

  IF v_offer.starts_at IS NOT NULL AND v_offer.starts_at > now() THEN
    RETURN false;
  END IF;

  IF v_offer.ends_at IS NOT NULL AND v_offer.ends_at <= now() THEN
    RETURN false;
  END IF;

  IF v_offer.total_usage_limit IS NOT NULL
     AND COALESCE(v_offer.usage_count, 0) >= v_offer.total_usage_limit THEN
    RETURN false;
  END IF;

  IF v_discount <= 0 THEN
    RETURN false;
  END IF;

  INSERT INTO public.offer_redemptions (
    offer_id, customer_id, user_id, trip_id, service_area_id,
    discount_pence, original_fare_pence, final_fare_pence, currency, status
  ) VALUES (
    p_offer_id, p_customer_id, p_user_id, p_trip_id, p_service_area_id,
    v_discount, v_original, v_final, COALESCE(NULLIF(btrim(p_currency), ''), 'GBP'), 'applied'
  );

  UPDATE public.offers
  SET usage_count = COALESCE(usage_count, 0) + 1
  WHERE id = p_offer_id;

  RETURN true;
EXCEPTION
  WHEN unique_violation THEN
    -- Concurrent insert of same offer+trip — treat as success (idempotent).
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_offer_for_trip(uuid, uuid, uuid, uuid, uuid, integer, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_offer_for_trip(uuid, uuid, uuid, uuid, uuid, integer, integer, integer, text) FROM anon;
REVOKE ALL ON FUNCTION public.consume_offer_for_trip(uuid, uuid, uuid, uuid, uuid, integer, integer, integer, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.consume_offer_for_trip(uuid, uuid, uuid, uuid, uuid, integer, integer, integer, text) TO service_role;

COMMENT ON FUNCTION public.consume_offer_for_trip(uuid, uuid, uuid, uuid, uuid, integer, integer, integer, text) IS
  'Atomically record a campaign offer redemption for a trip. Idempotent on (offer, trip); serializes concurrent books via FOR UPDATE on offers. service_role only.';
