-- Register ops_detect_edge_bulk_deploy (20270310184000) in the scheduled detection runner.
-- Split from 184000 because that migration was already recorded when the runner text was fetched.

CREATE OR REPLACE FUNCTION public.ops_run_all_detections()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_results jsonb := '{}'::jsonb;
  v_partial jsonb;
BEGIN
  -- Money integrity
  BEGIN SELECT ops_detect_missing_commissions() INTO v_partial;
    v_results := v_results || jsonb_build_object('missing_commissions', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('missing_commissions_error', SQLERRM); END;

  BEGIN SELECT ops_detect_missing_earnings() INTO v_partial;
    v_results := v_results || jsonb_build_object('missing_earnings', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('missing_earnings_error', SQLERRM); END;

  BEGIN SELECT ops_detect_failed_payments() INTO v_partial;
    v_results := v_results || jsonb_build_object('failed_payments', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('failed_payments_error', SQLERRM); END;

  BEGIN SELECT ops_detect_failed_payouts() INTO v_partial;
    v_results := v_results || jsonb_build_object('failed_payouts', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('failed_payouts_error', SQLERRM); END;

  BEGIN SELECT ops_detect_payment_gaps() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('payment_gaps_error', SQLERRM); END;

  BEGIN SELECT ops_detect_commission_gaps()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('commission_gaps_error', SQLERRM); END;

  BEGIN SELECT ops_detect_earning_gaps() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('earning_gaps_error', SQLERRM); END;

  BEGIN SELECT ops_detect_payout_failures() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('payout_failures_error', SQLERRM); END;

  -- Dispatch
  BEGIN SELECT ops_detect_stuck_dispatch() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('stuck_dispatch_error', SQLERRM); END;

  BEGIN SELECT ops_detect_dispatch_timeout_exceeded() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dispatch_timeout_error', SQLERRM); END;

  BEGIN SELECT ops_detect_notification_failures() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('notification_failures_error', SQLERRM); END;

  -- Duplication (53245 + 73051)
  BEGIN SELECT ops_detect_duplicate_payments()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_payments_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_commissions() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_commissions', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_commissions_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_bookings() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_bookings', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_bookings_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_payouts()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_payouts_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_earnings() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_earnings', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_earnings_error', SQLERRM); END;

  BEGIN SELECT ops_detect_duplicate_dispatches() INTO v_partial;
    v_results := v_results || jsonb_build_object('duplicate_dispatches', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('dup_dispatch_error', SQLERRM); END;

  BEGIN SELECT ops_detect_repeated_webhooks() INTO v_partial;
    v_results := v_results || jsonb_build_object('repeated_webhooks', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('repeated_webhooks_error', SQLERRM); END;

  BEGIN SELECT ops_detect_repeated_guest_submissions() INTO v_partial;
    v_results := v_results || jsonb_build_object('repeated_guest_submissions', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('repeated_guest_error', SQLERRM); END;

  -- Guest booking (53245)
  BEGIN SELECT ops_detect_guest_quote_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_quote_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_quote_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_checkout_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_checkout_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_checkout_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_booking_not_confirmed() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_booking_not_confirmed', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_not_confirmed_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_dropoffs() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_dropoffs', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_dropoffs_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_latency() INTO v_partial;
    v_results := v_results || jsonb_build_object('guest_latency', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_latency_error', SQLERRM); END;

  BEGIN SELECT ops_detect_guest_booking_failures()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('guest_booking_error', SQLERRM); END;

  -- Log-based (53245) — requires ops_logs production writer
  BEGIN SELECT ops_detect_error_spikes() INTO v_partial;
    v_results := v_results || jsonb_build_object('error_spikes', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('error_spikes_error', SQLERRM); END;

  BEGIN SELECT ops_detect_fatal_logs() INTO v_partial;
    v_results := v_results || jsonb_build_object('fatal_logs', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('fatal_logs_error', SQLERRM); END;

  BEGIN SELECT ops_detect_5xx_spikes() INTO v_partial;
    v_results := v_results || jsonb_build_object('5xx_spikes', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('5xx_spikes_error', SQLERRM); END;

  BEGIN SELECT ops_detect_latency_spikes() INTO v_partial;
    v_results := v_results || jsonb_build_object('latency_spikes', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('latency_spikes_error', SQLERRM); END;

  BEGIN SELECT ops_detect_edge_function_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('edge_function_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('edge_fn_error', SQLERRM); END;

  BEGIN SELECT ops_detect_webhook_failures() INTO v_partial;
    v_results := v_results || jsonb_build_object('webhook_failures', v_partial);
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('webhook_failures_error', SQLERRM); END;

  BEGIN SELECT ops_detect_log_anomalies()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('log_anomalies_error', SQLERRM); END;

  -- App performance
  BEGIN SELECT ops_detect_customer_app_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('customer_app_error', SQLERRM); END;

  BEGIN SELECT ops_detect_driver_app_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('driver_app_error', SQLERRM); END;

  BEGIN SELECT ops_detect_admin_panel_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('admin_panel_error', SQLERRM); END;

  BEGIN SELECT ops_detect_corporate_web_issues()::jsonb INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('corporate_web_error', SQLERRM); END;

  BEGIN SELECT ops_detect_corporate_booking_issues() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('corporate_booking_error', SQLERRM); END;

  BEGIN SELECT ops_detect_slow_screens() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('slow_screens_error', SQLERRM); END;

  BEGIN SELECT ops_detect_money_screen_delays() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('money_delays_error', SQLERRM); END;

  BEGIN SELECT ops_detect_api_latency_spikes() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('api_latency_error', SQLERRM); END;

  BEGIN SELECT ops_detect_version_issues() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('version_issues_error', SQLERRM); END;

  -- Phase 1 backend workflow detectors
  BEGIN SELECT ops_detect_contradictory_trip_state() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('contradictory_state_error', SQLERRM); END;

  BEGIN SELECT ops_detect_rematch_assignment_failed() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('rematch_error', SQLERRM); END;

  BEGIN SELECT ops_detect_offer_presets_missing() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('presets_missing_error', SQLERRM); END;

  BEGIN SELECT ops_detect_workflow_event_spikes() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('workflow_spikes_error', SQLERRM); END;

  -- Financial hygiene: provider order ids that cannot belong to Revolut (fixture residue)
  BEGIN SELECT ops_detect_invalid_provider_order_ids() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('invalid_provider_order_ids_error', SQLERRM); END;

  -- Deployment control: bulk / unlogged financial Edge deployments
  BEGIN SELECT ops_detect_edge_bulk_deploy() INTO v_partial; v_results := v_results || v_partial;
  EXCEPTION WHEN OTHERS THEN v_results := v_results || jsonb_build_object('edge_bulk_deploy_error', SQLERRM); END;

  RETURN v_results;
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('error', SQLERRM, 'partial_results', v_results);
END;
$function$
;
