ALTER TABLE public.document_storage_cleanup_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicle_driver_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicle_single_reconcile_report ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.document_storage_cleanup_queue, public.vehicle_driver_assignments, public.vehicle_single_reconcile_report FROM anon, authenticated;
GRANT ALL ON public.document_storage_cleanup_queue, public.vehicle_driver_assignments, public.vehicle_single_reconcile_report TO service_role;