CREATE OR REPLACE FUNCTION public.is_platform_member()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT auth.uid() IS NOT NULL AND (
    EXISTS (SELECT 1 FROM public.drivers d WHERE d.user_id = auth.uid() AND d.deleted_at IS NULL)
    OR EXISTS (
      SELECT 1 FROM public.customers c
      WHERE c.user_id = auth.uid()
        AND c.deleted_at IS NULL
        AND lower(coalesce(c.rider_status, 'active')) NOT IN ('suspended', 'disabled', 'deleted', 'blocked', 'banned')
    )
    OR public.is_platform_staff()
  )
$function$;