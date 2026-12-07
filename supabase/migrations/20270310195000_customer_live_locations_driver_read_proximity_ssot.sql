-- Customer live locations — Driver Realtime read SSOT.
--
-- Privacy model (permanent):
--   Display authority remains get_customer_live_for_driver (SECURITY DEFINER +
--   live driver lat/lng + haversine ≤ 1127 m + assignment + pre-pickup status).
--   Realtime postgres_changes may only notify an assigned driver who is within
--   0.7 mi of the booked pickup (drivers.current_lat/lng). Raw channel payloads
--   are never trusted by the Driver app — every event re-fetches via the RPC.
--
-- Change:
--   Drop the legacy SELECT policy that authorised an assigned driver with NO
--   proximity check (and a narrower status list). A single proximity-gated
--   SELECT policy remains, status allow-list aligned with the RPC.
--
-- Rollback: recreate the dropped policy if needed (see rollback/).

DROP POLICY IF EXISTS
  "Assigned driver can read passenger live location before pickup"
  ON public.customer_live_locations;

DROP POLICY IF EXISTS
  "Driver within 0.7 mile of pickup can read passenger location"
  ON public.customer_live_locations;

CREATE POLICY
  "Driver within 0.7 mile of pickup can read passenger location"
  ON public.customer_live_locations
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.trips t
      JOIN public.drivers d
        ON (d.id = t.driver_id OR d.id = t.confirmed_driver_id)
      WHERE t.id = customer_live_locations.trip_id
        AND d.user_id = auth.uid()
        AND t.status = ANY (ARRAY[
          'accepted',
          'confirmed',
          'driver_assigned',
          'en_route',
          'driver_en_route',
          'en_route_to_pickup',
          'enroute_to_pickup',
          'driver_arriving',
          'queued',
          'arrived',
          'arrived_pickup',
          'arrived_at_pickup',
          'at_pickup',
          'pickup_waiting',
          'waiting'
        ]::text[])
        AND d.current_lat IS NOT NULL
        AND d.current_lng IS NOT NULL
        AND t.pickup_latitude IS NOT NULL
        AND t.pickup_longitude IS NOT NULL
        AND public.haversine_meters(
              d.current_lat,
              d.current_lng,
              t.pickup_latitude,
              t.pickup_longitude
            ) <= (1127)::double precision
    )
  );

COMMENT ON POLICY
  "Driver within 0.7 mile of pickup can read passenger location"
  ON public.customer_live_locations IS
  'Realtime/SELECT: assigned driver only when within 1127 m of booked pickup. Display still via get_customer_live_for_driver.';
