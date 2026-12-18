-- Personal vouchers are ONECAB-funded (same settlement policy as global_offer).
-- Commissionable / driver_net use the pre-promotion fare; FR subsidy stamps
-- platform_promotion_subsidy_pence from voucher_discount_pence.
-- Also: git-track customer_personal_vouchers DDL/RLS + idempotent consume RPC.

-- ---------------------------------------------------------------------------
-- 1. Locked promotion resolver (SQL twin of tripSettlement.resolveLockedPromotionPence)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_trip_locked_promotion_pence(p_trip public.trips)
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF COALESCE(p_trip.discount_source, '') = 'global_offer' THEN
    RETURN GREATEST(0, COALESCE(p_trip.offer_discount_pence, 0));
  END IF;
  IF COALESCE(p_trip.discount_source, '') = 'personal_voucher' THEN
    RETURN GREATEST(0, COALESCE(p_trip.voucher_discount_pence, 0));
  END IF;
  RETURN 0;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. offer_global_offer_promotion_pence → platform-funded promo (offer OR voucher)
--    Name retained for call-site compatibility; body now includes personal_voucher.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.offer_global_offer_promotion_pence(p_trip public.trips)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_src text := COALESCE(NULLIF(btrim(p_trip.discount_source), ''), '');
  v_promo integer := 0;
  v_snap jsonb := CASE WHEN jsonb_typeof(p_trip.fare_snapshot_json) = 'object' THEN p_trip.fare_snapshot_json ELSE NULL END;
  v_book jsonb;
  v_fare jsonb;
  v_fare_source text;
BEGIN
  -- A negotiated fare supersedes the promotion (tripSettlement.isPromotionSupersededByNegotiation).
  IF p_trip.locked_offer_type = 'negotiated_offer' THEN RETURN 0; END IF;
  IF v_snap IS NOT NULL THEN
    IF v_snap ->> 'promotion_application_status' = 'SUPERSEDED_BY_NEGOTIATION' THEN RETURN 0; END IF;
    v_fare_source := v_snap ->> 'fare_source';
    IF v_fare_source IN ('negotiated', 'negotiated_offer') THEN RETURN 0; END IF;
  END IF;

  IF v_src = 'global_offer' THEN
    v_promo := GREATEST(0, COALESCE(p_trip.offer_discount_pence, 0));
  ELSIF v_src = 'personal_voucher' THEN
    v_promo := GREATEST(0, COALESCE(p_trip.voucher_discount_pence, 0));
  END IF;

  -- Trip row not yet stamped (finalize_paid_booking_session runs before bookingPostCommit):
  -- the consumed payment session snapshot is the evidence.
  IF v_src = '' AND p_trip.payment_session_id IS NOT NULL THEN
    SELECT ps.booking_snapshot, ps.fare_snapshot INTO v_book, v_fare
    FROM public.payment_sessions ps
    WHERE ps.id = p_trip.payment_session_id;
    v_src := COALESCE(
      NULLIF(btrim(CASE WHEN jsonb_typeof(v_book) = 'object' THEN v_book ->> 'discount_source' END), ''),
      NULLIF(btrim(CASE WHEN jsonb_typeof(v_fare) = 'object' THEN v_fare ->> 'discount_source' END), ''),
      ''
    );
    IF v_src = 'global_offer' AND v_promo = 0 THEN
      v_promo := GREATEST(
        public.offer_jsonb_pence(v_fare, 'offer_discount_pence'),
        public.offer_jsonb_pence(v_book, 'offer_discount_pence')
      );
    ELSIF v_src = 'personal_voucher' AND v_promo = 0 THEN
      v_promo := GREATEST(
        public.offer_jsonb_pence(v_fare, 'voucher_discount_pence'),
        public.offer_jsonb_pence(v_book, 'voucher_discount_pence'),
        public.offer_jsonb_pence(v_fare, 'discount_pence'),
        public.offer_jsonb_pence(v_book, 'discount_pence')
      );
    END IF;
  END IF;

  IF v_src NOT IN ('global_offer', 'personal_voucher') THEN RETURN 0; END IF;
  RETURN v_promo;
END;
$function$;

REVOKE ALL ON FUNCTION public.offer_global_offer_promotion_pence(public.trips) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.offer_global_offer_promotion_pence(public.trips) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Subsidy stamp — recognise personal_voucher as platform-funded
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.stamp_platform_promotion_subsidy()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_locked integer := 0;
  v_gap integer := 0;
BEGIN
  -- Commission Wallet (driver-collected) trips never carry a platform subsidy leg.
  IF COALESCE(NEW.financial_model, 'PLATFORM_COLLECTED') <> 'PLATFORM_COLLECTED' THEN
    NEW.platform_promotion_subsidy_pence := 0;
    RETURN NEW;
  END IF;

  IF COALESCE(NEW.discount_source, '') = 'global_offer' THEN
    v_locked := GREATEST(0, COALESCE(NEW.offer_discount_pence, 0));
  ELSIF COALESCE(NEW.discount_source, '') = 'personal_voucher' THEN
    v_locked := GREATEST(0, COALESCE(NEW.voucher_discount_pence, 0));
  ELSE
    NEW.platform_promotion_subsidy_pence := 0;
    RETURN NEW;
  END IF;

  IF v_locked = 0 OR NEW.driver_net_pence IS NULL OR NEW.commission_pence IS NULL THEN
    NEW.platform_promotion_subsidy_pence := 0;
    RETURN NEW;
  END IF;

  -- Subsidy exists only when settlement stamped driver+commission on the PRE-promotion fare.
  v_gap := COALESCE(NEW.driver_net_pence, 0)
         + COALESCE(NEW.commission_pence, 0)
         - GREATEST(0, COALESCE(NEW.final_fare_pence, 0));

  NEW.platform_promotion_subsidy_pence := GREATEST(0, LEAST(v_locked, v_gap));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_stamp_platform_promotion_subsidy ON public.trips;
CREATE TRIGGER trg_stamp_platform_promotion_subsidy
  BEFORE INSERT OR UPDATE OF driver_net_pence, commission_pence, final_fare_pence,
    offer_discount_pence, voucher_discount_pence, discount_source, financial_model
  ON public.trips
  FOR EACH ROW
  EXECUTE FUNCTION public.stamp_platform_promotion_subsidy();

-- ---------------------------------------------------------------------------
-- 4. customer_personal_vouchers DDL (IF NOT EXISTS) + RLS + consume RPC
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.customer_personal_vouchers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  code text NOT NULL,
  discount_type text NOT NULL CHECK (discount_type IN ('fixed', 'percent')),
  discount_value numeric NOT NULL CHECK (discount_value > 0),
  min_fare numeric NOT NULL DEFAULT 0 CHECK (min_fare >= 0),
  max_uses integer NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at timestamptz NULL,
  is_active boolean NOT NULL DEFAULT true,
  notes text NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_redeemed_trip_id uuid NULL REFERENCES public.trips(id) ON DELETE SET NULL,
  CONSTRAINT customer_personal_vouchers_code_unique UNIQUE (code),
  CONSTRAINT customer_personal_vouchers_used_lte_max CHECK (used_count <= max_uses)
);

ALTER TABLE public.customer_personal_vouchers
  ADD COLUMN IF NOT EXISTS last_redeemed_trip_id uuid REFERENCES public.trips(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_customer_personal_vouchers_customer_id
  ON public.customer_personal_vouchers (customer_id);

CREATE INDEX IF NOT EXISTS idx_customer_personal_vouchers_code_upper
  ON public.customer_personal_vouchers (upper(code));

ALTER TABLE public.customer_personal_vouchers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_personal_vouchers_admin_all ON public.customer_personal_vouchers;
CREATE POLICY customer_personal_vouchers_admin_all
  ON public.customer_personal_vouchers
  FOR ALL
  TO authenticated
  USING (public.is_admin() OR public.is_platform_staff())
  WITH CHECK (public.is_admin() OR public.is_platform_staff());

DROP POLICY IF EXISTS customer_personal_vouchers_owner_select ON public.customer_personal_vouchers;
CREATE POLICY customer_personal_vouchers_owner_select
  ON public.customer_personal_vouchers
  FOR SELECT
  TO authenticated
  USING (
    customer_id IN (
      SELECT c.id FROM public.customers c WHERE c.user_id = auth.uid()
    )
  );

GRANT SELECT, INSERT, UPDATE ON public.customer_personal_vouchers TO authenticated;
GRANT ALL ON public.customer_personal_vouchers TO service_role;

-- Per-trip redemption ledger — last_redeemed_trip_id alone is NOT enough:
-- after voucher A→trip1 then A→trip2, a delayed CTAP retry for trip1 would see
-- last_redeemed_trip_id=trip2 and wrongly increment used_count again.
CREATE TABLE IF NOT EXISTS public.personal_voucher_redemptions (
  voucher_id uuid NOT NULL REFERENCES public.customer_personal_vouchers(id) ON DELETE CASCADE,
  trip_id uuid NOT NULL REFERENCES public.trips(id) ON DELETE CASCADE,
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (voucher_id, trip_id)
);

CREATE INDEX IF NOT EXISTS idx_personal_voucher_redemptions_trip_id
  ON public.personal_voucher_redemptions (trip_id);

ALTER TABLE public.personal_voucher_redemptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS personal_voucher_redemptions_admin_select ON public.personal_voucher_redemptions;
CREATE POLICY personal_voucher_redemptions_admin_select
  ON public.personal_voucher_redemptions
  FOR SELECT
  TO authenticated
  USING (public.is_admin() OR public.is_platform_staff());

REVOKE ALL ON public.personal_voucher_redemptions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.personal_voucher_redemptions TO authenticated;
GRANT ALL ON public.personal_voucher_redemptions TO service_role;

-- Atomic consume: FOR UPDATE voucher + unique (voucher, trip) ledger insert.
-- Idempotent forever per trip; max_uses enforced; concurrent bookings serialize on voucher row.
CREATE OR REPLACE FUNCTION public.consume_personal_voucher(
  p_voucher_id uuid,
  p_trip_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_row public.customer_personal_vouchers%ROWTYPE;
BEGIN
  IF p_voucher_id IS NULL OR p_trip_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v_row
  FROM public.customer_personal_vouchers
  WHERE id = p_voucher_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Permanent per-trip idempotency (survives later redemptions of the same voucher).
  IF EXISTS (
    SELECT 1
    FROM public.personal_voucher_redemptions r
    WHERE r.voucher_id = p_voucher_id
      AND r.trip_id = p_trip_id
  ) THEN
    RETURN true;
  END IF;

  IF NOT COALESCE(v_row.is_active, false) THEN
    RETURN false;
  END IF;
  IF COALESCE(v_row.used_count, 0) >= COALESCE(v_row.max_uses, 0) THEN
    RETURN false;
  END IF;
  IF v_row.expires_at IS NOT NULL AND v_row.expires_at <= now() THEN
    RETURN false;
  END IF;

  INSERT INTO public.personal_voucher_redemptions (voucher_id, trip_id)
  VALUES (p_voucher_id, p_trip_id);

  UPDATE public.customer_personal_vouchers
  SET
    used_count = used_count + 1,
    last_redeemed_trip_id = p_trip_id,
    is_active = CASE
      WHEN used_count + 1 >= max_uses THEN false
      ELSE is_active
    END
  WHERE id = p_voucher_id
    AND used_count < max_uses;

  IF NOT FOUND THEN
    -- Race: another session consumed the last use between our checks and update.
    DELETE FROM public.personal_voucher_redemptions
    WHERE voucher_id = p_voucher_id AND trip_id = p_trip_id;
    RETURN false;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_personal_voucher(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_personal_voucher(uuid, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.consume_personal_voucher(uuid, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.consume_personal_voucher(uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.consume_personal_voucher(uuid, uuid) IS
  'Atomically consume a personal voucher for a trip. Ledger-idempotent on (voucher, trip); serializes concurrent books via FOR UPDATE. service_role only.';
