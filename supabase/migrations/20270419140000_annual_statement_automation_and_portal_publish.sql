-- Annual statement automation settings, plus portal visibility for statements
-- already generated. Does not create, recalculate, or email historical statements.

CREATE TABLE IF NOT EXISTS public.annual_statement_schedule_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  is_auto_generate_enabled boolean NOT NULL DEFAULT false,
  is_auto_send_enabled boolean NOT NULL DEFAULT false,
  period_mode text CHECK (period_mode IS NULL OR period_mode IN ('tax_year', 'calendar_year')),
  generation_days_after_period_end integer CHECK (
    generation_days_after_period_end IS NULL
    OR (generation_days_after_period_end >= 0 AND generation_days_after_period_end <= 60)
  ),
  send_hour integer CHECK (send_hour IS NULL OR (send_hour >= 0 AND send_hour <= 23)),
  timezone text,
  automation_activated_at timestamptz,
  last_scheduler_checked_at timestamptz,
  last_run_at timestamptz,
  last_run_status text,
  last_run_error text,
  last_run_invoice_count integer,
  last_delivery_at timestamptz,
  last_delivery_status text,
  last_delivery_sent_count integer,
  last_delivery_failed_count integer,
  next_run_at timestamptz,
  automation_health text,
  automation_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

COMMENT ON TABLE public.annual_statement_schedule_configs IS
  'Admin-saved annual driver statement automation. Period mode, timing, and timezone come only from this row.';

COMMENT ON COLUMN public.annual_statement_schedule_configs.automation_activated_at IS
  'Set when Auto-Generate is first enabled. Annual windows that passed before this instant are not generated or emailed.';

ALTER TABLE public.annual_statement_schedule_configs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.annual_statement_schedule_configs FROM PUBLIC, anon;
GRANT SELECT, UPDATE ON TABLE public.annual_statement_schedule_configs TO authenticated;
GRANT ALL ON TABLE public.annual_statement_schedule_configs TO service_role;

DROP POLICY IF EXISTS "Staff with annual statements page can view annual schedule"
  ON public.annual_statement_schedule_configs;
CREATE POLICY "Staff with annual statements page can view annual schedule"
  ON public.annual_statement_schedule_configs
  FOR SELECT TO authenticated
  USING (public.staff_has_page_access('annual-taxi-report'));

DROP POLICY IF EXISTS "Staff with annual statements page can update annual schedule"
  ON public.annual_statement_schedule_configs;
CREATE POLICY "Staff with annual statements page can update annual schedule"
  ON public.annual_statement_schedule_configs
  FOR UPDATE TO authenticated
  USING (public.staff_has_page_access('annual-taxi-report'))
  WITH CHECK (public.staff_has_page_access('annual-taxi-report'));

INSERT INTO public.annual_statement_schedule_configs (
  is_auto_generate_enabled,
  is_auto_send_enabled
)
SELECT false, false
WHERE NOT EXISTS (SELECT 1 FROM public.annual_statement_schedule_configs);

-- Portal lists sent, viewed, and finalized. A generated PDF is enough for the
-- driver's own account. This does not mark email as sent.
UPDATE public.invoices
SET
  status = 'sent',
  sent_at = COALESCE(sent_at, now())
WHERE driver_id IS NOT NULL
  AND pdf_storage_path IS NOT NULL
  AND status IN ('draft', 'finalized')
  AND COALESCE(invoice_email_sent, false) = false;
