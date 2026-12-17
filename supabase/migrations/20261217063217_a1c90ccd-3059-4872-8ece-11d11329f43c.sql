DROP POLICY IF EXISTS "Active staff admins can read settings" ON public.admin_settings;

CREATE OR REPLACE FUNCTION public.staff_is_active()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.staff_profiles sp
      WHERE sp.user_id = auth.uid()
        AND sp.is_active = true
    );
$$;

REVOKE ALL ON FUNCTION public.staff_is_active() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_is_active() TO authenticated, service_role;

CREATE POLICY "Active staff admins can read settings"
ON public.admin_settings
FOR SELECT
TO authenticated
USING (
  public.has_role((SELECT auth.uid()), 'admin'::public.app_role)
  AND (SELECT public.staff_is_active())
);

CREATE POLICY "Active staff admins can manage settings"
ON public.admin_settings
FOR ALL
TO authenticated
USING (
  public.has_role((SELECT auth.uid()), 'admin'::public.app_role)
  AND (SELECT public.staff_is_active())
)
WITH CHECK (
  public.has_role((SELECT auth.uid()), 'admin'::public.app_role)
  AND (SELECT public.staff_is_active())
);
