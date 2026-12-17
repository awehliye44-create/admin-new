DROP POLICY IF EXISTS "Admins can manage settings" ON public.admin_settings;
DROP POLICY IF EXISTS "Admins can read settings" ON public.admin_settings;

CREATE POLICY "Active staff admins can read settings"
ON public.admin_settings
FOR SELECT
TO authenticated
USING (
  public.has_role(auth.uid(), 'admin'::public.app_role)
  AND public.staff_has_any_page_access(ARRAY(SELECT page_slug FROM public.role_page_permissions))
);
