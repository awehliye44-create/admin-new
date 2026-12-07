-- Rollback for 20270310195000_customer_live_locations_driver_read_proximity_ssot.sql
-- Restores the legacy non-proximity assigned-driver SELECT policy (narrower statuses).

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

CREATE POLICY
  "Assigned driver can read passenger live location before pickup"
  ON public.customer_live_locations
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.trips t
      WHERE t.id = customer_live_locations.trip_id
        AND t.driver_id = public.current_driver_profile_id()
        AND t.status = ANY (ARRAY[
          'accepted',
          'en_route_to_pickup',
          'enroute_to_pickup',
          'arrived',
          'arrived_pickup'
        ]::text[])
    )
  );
