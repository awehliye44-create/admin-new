-- Scheduled booking fee (SA-level, default off).
-- Book Schedule may add a fixed platform-retained fee once when enabled.
-- Book now always charges £0 for this component.
-- Applied fee is snapshotted on trips so later Admin toggles do not reprice.

ALTER TABLE public.service_areas
  ADD COLUMN IF NOT EXISTS scheduled_booking_fee_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS scheduled_booking_fee_pence integer NOT NULL DEFAULT 0;

ALTER TABLE public.service_areas
  DROP CONSTRAINT IF EXISTS service_areas_scheduled_booking_fee_pence_nonneg_chk;

ALTER TABLE public.service_areas
  ADD CONSTRAINT service_areas_scheduled_booking_fee_pence_nonneg_chk
  CHECK (scheduled_booking_fee_pence >= 0);

COMMENT ON COLUMN public.service_areas.scheduled_booking_fee_enabled IS
  'When true, Book Schedule quotes may add scheduled_booking_fee_pence once (capability-gated). Book now never applies it. Default false.';
COMMENT ON COLUMN public.service_areas.scheduled_booking_fee_pence IS
  'Fixed Scheduled booking fee in integer pence. Ignored when scheduled_booking_fee_enabled is false. Must be >= 0.';

ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS scheduled_booking_fee_pence integer NOT NULL DEFAULT 0;

ALTER TABLE public.trips
  DROP CONSTRAINT IF EXISTS trips_scheduled_booking_fee_pence_nonneg_chk;

ALTER TABLE public.trips
  ADD CONSTRAINT trips_scheduled_booking_fee_pence_nonneg_chk
  CHECK (scheduled_booking_fee_pence >= 0);

COMMENT ON COLUMN public.trips.scheduled_booking_fee_pence IS
  'Snapshotted Scheduled booking fee (pence) applied at booking confirm. Platform-retained; not commissionable; not driver earning. Immutable for the trip; Admin SA changes must not reprice.';

-- Harden Admin saves: enabled requires a positive amount; disabled forces charge path to treat as 0.
CREATE OR REPLACE FUNCTION public.service_areas_scheduled_booking_fee_validate()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF NEW.scheduled_booking_fee_pence IS NULL OR NEW.scheduled_booking_fee_pence < 0
     OR NEW.scheduled_booking_fee_pence <> trunc(NEW.scheduled_booking_fee_pence)
  THEN
    RAISE EXCEPTION 'scheduled_booking_fee_pence must be a non-negative integer'
      USING ERRCODE = '22023';
  END IF;

  IF NEW.scheduled_booking_fee_enabled IS TRUE AND NEW.scheduled_booking_fee_pence <= 0 THEN
    RAISE EXCEPTION 'scheduled_booking_fee_enabled requires scheduled_booking_fee_pence > 0'
      USING ERRCODE = '22023';
  END IF;

  IF NEW.scheduled_booking_fee_enabled IS NOT TRUE THEN
    NEW.scheduled_booking_fee_enabled := false;
  END IF;

  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_service_areas_scheduled_booking_fee_validate ON public.service_areas;
CREATE TRIGGER trg_service_areas_scheduled_booking_fee_validate
  BEFORE INSERT OR UPDATE OF scheduled_booking_fee_enabled, scheduled_booking_fee_pence
  ON public.service_areas
  FOR EACH ROW
  EXECUTE FUNCTION public.service_areas_scheduled_booking_fee_validate();
