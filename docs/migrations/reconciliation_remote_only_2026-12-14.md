# Migration reconciliation — 22 remote-only versions (2026-12-14)

Read-only. Recovered blobs live under `docs/migrations/recovered/2026-12-14/` — **not** `supabase/migrations/`.
No re-apply. No fabricated SQL.

Summary: `{'UNRECOVERED': 3, 'ALTERNATE_VERSION_SAME_NAME': 9, 'EXACT_RECOVERED_FROM_GIT': 10}`

| Remote version | Name | Status | Package path |
|---|---|---|---|
| `20261106194500` | `hotfix_digital_payment_gate_enum_cast` | **UNRECOVERED** | `—` |
| `20261118140538` | `driver_wallet_bonus_payout_eligible` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261118140538__ALTERNATE_FROM__20270226170000_driver_wallet_bonus_payout_eligible.sql` |
| `20261119133747` | `accept_ride_offer_lock_timeout_retry` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261119133747__ALTERNATE_FROM__20270227130000_accept_ride_offer_lock_timeout_retry.sql` |
| `20261119162048` | `driver_trip_bonus_financial_integrity` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261119162048__ALTERNATE_FROM__20261119161411_driver_trip_bonus_financial_integrity.sql` |
| `20261119180242` | `bug48_stop_workflow_edge_failure_ops_detect` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261119180242__ALTERNATE_FROM__20261119180000_bug48_stop_workflow_edge_failure_ops_detect.sql` |
| `20261119214755` | `sql_wave_towards_destination_filter` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261119214755__ALTERNATE_FROM__20261119214719_sql_wave_towards_destination_filter.sql` |
| `20261120182937` | `booking_ownership_role_isolation` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261120182937__ALTERNATE_FROM__20270227180000_booking_ownership_role_isolation.sql` |
| `20261120184546` | `booking_session_role_isolation` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261120184546__ALTERNATE_FROM__20270227190000_booking_session_role_isolation.sql` |
| `20261120215141` | `bug59_no_show_eligibility_helper` | **UNRECOVERED** | `—` |
| `20261121123717` | `customer_negotiation_view_realtime_67a` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261121123717__ALTERNATE_FROM__20261121120000_customer_negotiation_view_realtime_67a.sql` |
| `20261122223932` | `customer_trip_notification_deliveries` | **ALTERNATE_VERSION_SAME_NAME** | `docs/migrations/recovered/2026-12-14/20261122223932__ALTERNATE_FROM__20270228120000_customer_trip_notification_deliveries.sql` |
| `20261214083026` | `dbf63120-9656-467d-9a14-c187780c7423` | **UNRECOVERED** | `—` |
| `20261217120000` | `shortfall_recovery_job_health` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261217120000__EXACT_FROM_GIT__20261217120000_shortfall_recovery_job_health.sql` |
| `20261218120000` | `find_or_create_customer_activate_when_phone_verified` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261218120000__EXACT_FROM_GIT__20261218120000_find_or_create_customer_activate_when_phone_verified.sql` |
| `20261219120000` | `payout_item_provider_sync_forward_only` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261219120000__EXACT_FROM_GIT__20261219120000_payout_item_provider_sync_forward_only.sql` |
| `20261220120000` | `economic_date_partial_capture_non_destructive_release` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261220120000__EXACT_FROM_GIT__20261220120000_economic_date_partial_capture_non_destructive_release.sql` |
| `20261223140000` | `ride_offer_realtime_health_mk261026001` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261223140000__EXACT_FROM_GIT__20261223140000_ride_offer_realtime_health_mk261026001.sql` |
| `20261227190000` | `app_support_live_chat_close_policies` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261227190000__EXACT_FROM_GIT__20261227190000_app_support_live_chat_close_policies.sql` |
| `20261228193000` | `admin_rider_status_keep_session_for_banner` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261228193000__EXACT_FROM_GIT__20261228193000_admin_rider_status_keep_session_for_banner.sql` |
| `20261228194500` | `customers_realtime_for_restriction_banner` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20261228194500__EXACT_FROM_GIT__20261228194500_customers_realtime_for_restriction_banner.sql` |
| `20270311150000` | `driver_standards_timing_shadow_instrumentation` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20270311150000__EXACT_FROM_GIT__20270311150000_driver_standards_timing_shadow_instrumentation.sql` |
| `20270313120000` | `fare_negotiation_binding_counter_rebroadcast_gross` | **EXACT_RECOVERED_FROM_GIT** | `docs/migrations/recovered/2026-12-14/20270313120000__EXACT_FROM_GIT__20270313120000_fare_negotiation_binding_counter_rebroadcast_gross.sql` |

## Distinction rules
- **EXACT_RECOVERED_FROM_GIT** — original SQL blob from git history.
- **ALTERNATE_VERSION_SAME_NAME** — local file with same logical name but different version stamp; candidate only.
- **UNRECOVERED** — no artifact (includes Studio UUID). Do not invent.

