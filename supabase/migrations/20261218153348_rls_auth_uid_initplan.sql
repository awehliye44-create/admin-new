-- Recovered from production schema_migrations 20261218153348 (eaba430c-c81d-40db-b245-d4ec4e875501).
-- Already applied on the live project. Do not re-apply blindly.
ALTER POLICY "Admin full access to driver_live_locations" ON public.driver_live_locations
  USING (has_role((select auth.uid()), 'admin'::app_role))
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role));
ALTER POLICY "Drivers can view their own live location" ON public.driver_live_locations
  USING (EXISTS (SELECT 1 FROM public.drivers d
    WHERE d.id = driver_live_locations.driver_id AND d.user_id = (select auth.uid())));

ALTER POLICY "Admin access dispatch_candidates_log" ON public.dispatch_candidates_log
  USING (has_role((select auth.uid()), 'admin'::app_role))
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role));

ALTER POLICY "Admins can insert geofence events" ON public.geofence_events
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role));
ALTER POLICY "Admins can view all geofence events" ON public.geofence_events
  USING (has_role((select auth.uid()), 'admin'::app_role));
ALTER POLICY "Service role can manage geofence events" ON public.geofence_events
  USING ((select auth.role()) = 'service_role'::text);

ALTER POLICY "Active places are viewable by everyone" ON public.places
  TO authenticated
  USING (is_active = true OR has_role((select auth.uid()), 'admin'::app_role));
DROP POLICY IF EXISTS "Visitors can view active places" ON public.places;
CREATE POLICY "Visitors can view active places" ON public.places
  FOR SELECT TO anon USING (is_active = true);
ALTER POLICY "Admins can delete places" ON public.places
  TO authenticated
  USING (has_role((select auth.uid()), 'admin'::app_role));
ALTER POLICY "Admins can insert places" ON public.places
  TO authenticated
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role));
ALTER POLICY "Admins can update places" ON public.places
  TO authenticated
  USING (has_role((select auth.uid()), 'admin'::app_role))
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role));

ALTER POLICY "Admins can create statement schedules" ON public.statement_schedule_configs
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role));
ALTER POLICY "Admins can update statement schedules" ON public.statement_schedule_configs
  USING (has_role((select auth.uid()), 'admin'::app_role))
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role));
ALTER POLICY "Admins can view statement schedules" ON public.statement_schedule_configs
  USING (has_role((select auth.uid()), 'admin'::app_role));

ALTER POLICY "Admin or staff manage campaign templates" ON public.campaign_heads_up_templates
  USING (has_role((select auth.uid()), 'admin'::app_role) OR EXISTS (SELECT 1 FROM public.staff_profiles sp
    WHERE sp.user_id = (select auth.uid()) AND sp.is_active = true))
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role) OR EXISTS (SELECT 1 FROM public.staff_profiles sp
    WHERE sp.user_id = (select auth.uid()) AND sp.is_active = true));
ALTER POLICY "Admin or staff read campaign templates" ON public.campaign_heads_up_templates
  USING (has_role((select auth.uid()), 'admin'::app_role) OR EXISTS (SELECT 1 FROM public.staff_profiles sp
    WHERE sp.user_id = (select auth.uid()) AND sp.is_active = true));

ALTER POLICY "Admin or staff manage campaigns" ON public.campaign_heads_up_campaigns
  USING (has_role((select auth.uid()), 'admin'::app_role) OR EXISTS (SELECT 1 FROM public.staff_profiles sp
    WHERE sp.user_id = (select auth.uid()) AND sp.is_active = true))
  WITH CHECK (has_role((select auth.uid()), 'admin'::app_role) OR EXISTS (SELECT 1 FROM public.staff_profiles sp
    WHERE sp.user_id = (select auth.uid()) AND sp.is_active = true));
ALTER POLICY "Staff read campaigns" ON public.campaign_heads_up_campaigns
  USING (has_role((select auth.uid()), 'admin'::app_role) OR EXISTS (SELECT 1 FROM public.staff_profiles sp
    WHERE sp.user_id = (select auth.uid()) AND sp.is_active = true));

ALTER POLICY "Admin or staff read all campaign deliveries" ON public.campaign_heads_up_deliveries
  USING (has_role((select auth.uid()), 'admin'::app_role) OR EXISTS (SELECT 1 FROM public.staff_profiles sp
    WHERE sp.user_id = (select auth.uid()) AND sp.is_active));
ALTER POLICY "Users read own campaign deliveries" ON public.campaign_heads_up_deliveries
  USING ((select auth.uid()) = user_id);
ALTER POLICY "Users update own campaign deliveries" ON public.campaign_heads_up_deliveries
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id
    AND status = ANY (ARRAY['opened'::text, 'tapped'::text, 'dismissed'::text]));
