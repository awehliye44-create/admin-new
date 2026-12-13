-- Adaptive JIT: controlled bidirectional sticky deadline postponement.
--
-- Timestamp note (canonical ordering, Dec 2026):
-- This repo's applied migration chain already advances through 20270313*
-- (March 2027-prefixed filenames). 20270314120000 is the next sequential
-- version after 20270313130000_scheduled_booking_fee_ssot.sql — not a calendar
-- claim that the change lands in March 2027. Do not rename to 20261213* or it
-- would sort behind already-applied 2027* migrations and break ordering.
--
-- Additive / backward compatible:
-- - New trips columns are nullable or DEFAULT-safe.
-- - Feature flag defaults FALSE → deployed Edge that never reads these columns
--   continues earlier-only sticky behaviour.
-- - No UPDATE backfill, no table rewrite, no destructive DROP.
-- - Existing scheduled jobs unchanged until jit_adaptive_postpone_enabled=true
--   AND the Adaptive Edge build is deployed.

ALTER TABLE public.global_dispatch_settings
  ADD COLUMN IF NOT EXISTS jit_adaptive_postpone_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.global_dispatch_settings.jit_adaptive_postpone_enabled IS
  'Adaptive JIT: when true, allow controlled two-pass postponement of sticky activate_at. Default false = earlier-only sticky (production-safe).';

UPDATE public.global_dispatch_settings
SET jit_adaptive_postpone_enabled = false
WHERE singleton = true
  AND jit_adaptive_postpone_enabled IS DISTINCT FROM false;

ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS scheduled_jit_postpone_candidate_at timestamptz,
  ADD COLUMN IF NOT EXISTS scheduled_jit_postpone_confirm_samples integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS scheduled_jit_postpone_evidence_key text,
  ADD COLUMN IF NOT EXISTS scheduled_jit_postpone_observed_at timestamptz,
  ADD COLUMN IF NOT EXISTS scheduled_jit_pre_postpone_activate_at timestamptz;

COMMENT ON COLUMN public.trips.scheduled_jit_postpone_candidate_at IS
  'Adaptive JIT: conservative later deadline candidate awaiting second reliable confirmation before sticky postpone.';
COMMENT ON COLUMN public.trips.scheduled_jit_postpone_confirm_samples IS
  'Adaptive JIT: consecutive reliable route_fresh passes supporting postpone (CAS-guarded; cleared on pull-earlier / identity reset / arm / flag-off).';
COMMENT ON COLUMN public.trips.scheduled_jit_postpone_evidence_key IS
  'Adaptive JIT: trip|driver|pickup|basis identity key for postpone confirmation continuity.';
COMMENT ON COLUMN public.trips.scheduled_jit_postpone_observed_at IS
  'Adaptive JIT: wall time of the last accepted confirmation observation — second confirm requires ≥45s gap so overlapping cron workers cannot double-count.';
COMMENT ON COLUMN public.trips.scheduled_jit_pre_postpone_activate_at IS
  'Adaptive JIT: sticky activate_at captured before first successful postpone — restored when jit_adaptive_postpone_enabled is turned OFF.';
