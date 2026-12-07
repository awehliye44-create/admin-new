-- D2 follow-up: resolve commission_missing alerts/events that the pre-20270310192000 detector raised against trips
-- whose commission evidence is complete under the canonical payment-model SSOT (ops_classify_trip_commission = 'ok').
--
-- Evidence-gated, not id-gated: only rows whose trip classifies 'ok' right now are touched. Alert and event rows are
-- never deleted; status/resolved flip and the reason is appended to metadata so the audit history is preserved.
-- Alerts the 6-hour stale sweep already auto-resolved are only annotated (status untouched).
-- No change to any trip, payment, ledger, settlement or wallet record.

WITH candidates AS (
  SELECT a.id, c.classification, to_jsonb(c) - 'classification' AS evidence
  FROM public.ops_alerts a
  CROSS JOIN LATERAL public.ops_classify_trip_commission(a.related_trip_id) c
  WHERE a.fingerprint LIKE 'commission_missing:%'
    AND a.related_trip_id IS NOT NULL
    AND c.classification = 'ok'
),
open_resolved AS (
  UPDATE public.ops_alerts a
  SET status = 'resolved',
      resolved_at = now(),
      updated_at = now(),
      metadata = COALESCE(a.metadata, '{}'::jsonb) || jsonb_build_object(
        'resolution', 'false_positive',
        'resolved_reason', 'Pre-20270310192000 detector expected payments.commission_amount_pence or a PLATFORM_COMMISSION ledger row; the canonical PLATFORM_COLLECTED architecture records commission as trips.commission_pence + TRIP_EARNING_NET. Trip classifies ok under ops_classify_trip_commission.',
        'resolved_by_migration', '20270310193000',
        'classification_evidence', cand.evidence
      )
  FROM candidates cand
  WHERE a.id = cand.id
    AND a.status IN ('open', 'acknowledged')
  RETURNING a.id
),
annotated AS (
  UPDATE public.ops_alerts a
  SET updated_at = now(),
      metadata = COALESCE(a.metadata, '{}'::jsonb) || jsonb_build_object(
        'resolution', 'false_positive',
        'resolved_reason', 'Auto-resolved by the stale sweep before correction; trip classifies ok under ops_classify_trip_commission (payment-model SSOT, migration 20270310192000).',
        'annotated_by_migration', '20270310193000',
        'classification_evidence', cand.evidence
      )
  FROM candidates cand
  WHERE a.id = cand.id
    AND a.status = 'resolved'
    AND NOT (COALESCE(a.metadata, '{}'::jsonb) ? 'resolution')
  RETURNING a.id
)
UPDATE public.ops_events e
SET resolved = true,
    resolved_at = now(),
    metadata = COALESCE(e.metadata, '{}'::jsonb) || jsonb_build_object(
      'resolution', 'false_positive',
      'resolved_by_migration', '20270310193000',
      'classification_evidence', cand.evidence
    )
FROM candidates cand
JOIN public.ops_alerts a ON a.id = cand.id
WHERE e.alert_id = a.id
  AND e.event_type = 'commission_missing'
  AND e.resolved = false;
