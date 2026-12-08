DROP POLICY IF EXISTS customer_alert_sound_device_status_insert ON public.customer_alert_sound_device_status;
DROP POLICY IF EXISTS customer_alert_sound_device_status_update ON public.customer_alert_sound_device_status;
CREATE POLICY customer_alert_sound_device_status_insert ON public.customer_alert_sound_device_status
  FOR INSERT TO authenticated WITH CHECK (passenger_id = auth.uid());
CREATE POLICY customer_alert_sound_device_status_update ON public.customer_alert_sound_device_status
  FOR UPDATE TO authenticated USING (passenger_id = auth.uid()) WITH CHECK (passenger_id = auth.uid());