# Migration history discrepancy register

**Scope:** Linked production `schema_migrations` vs canonical `admin-new` `origin/main`.  
**Date:** 2026-12-13.  
**Not in scope:** applying, repairing, reverting, or inventing SQL.

`20261213180000_passenger_map_nearby_drivers_eligibility` is **reconciled** (live body matches committed file; history row present). This register covers the **remaining** drift that still blocks `supabase db push --linked`.

## Summary

| Class | Count | Action |
|---|---|---|
| Present on both (same version) | 997 | none |
| Remote version with **no** matching local filename | 21 | recover file or map to a **renumbered** local file; do **not** `repair --status applied` blindly |
| Local file version **not** on remote | 34 | do **not** push until pairing is confirmed; many are the same change under a later timestamp |
| Invented replacements | 0 | forbidden |

## Remote-only versions (in production history, missing from `origin/main` filenames)

| Remote version | Live `schema_migrations.name` | Git recovery | Pairing / notes |
|---|---|---|---|
| `20261106194500` | `hotfix_digital_payment_gate_enum_cast` | **No git path.** Statements prefix: `enforce_digital_payment_gate` text-cast. Later `origin/main` still redefines that function (`20261230120000`, others). | Unrecovered original file. Treat as live hotfix; do not re-apply. |
| `20261118140538` | `driver_wallet_bonus_payout_eligible` | Local file **`20270226170000_driver_wallet_bonus_payout_eligible.sql`** (same name, different timestamp) | Timestamp drift. Compare file to live function before any restore-as-`20261118140538`. |
| `20261119133747` | `accept_ride_offer_lock_timeout_retry` | Local **`20270227130000_accept_ride_offer_lock_timeout_retry.sql`** | Timestamp drift. |
| `20261119162048` | `driver_trip_bonus_financial_integrity` | Local **`20261119161411_driver_trip_bonus_financial_integrity.sql`** (4s earlier stamp) | Near-duplicate version ids. Live statements = `"placeholder"`. |
| `20261119180242` | `bug48_stop_workflow_edge_failure_ops_detect` | Local **`20261119180000_bug48_stop_workflow_edge_failure_ops_detect.sql`** | Timestamp drift (42s). |
| `20261119214755` | `sql_wave_towards_destination_filter` | Local **`20261119214719_sql_wave_towards_destination_filter.sql`** | Timestamp drift (36s). |
| `20261120182937` | `booking_ownership_role_isolation` | Local **`20270227180000_booking_ownership_role_isolation.sql`** | Timestamp drift. |
| `20261120184546` | `booking_session_role_isolation` | Local **`20270227190000_booking_session_role_isolation.sql`** | Timestamp drift. |
| `20261120215141` | `bug59_no_show_eligibility_helper` | No file with that exact name. Closest local **`20261120214810_bug59_no_show_eligibility_ssot.sql`** (`resolve_pickup_no_show_eligibility`). | Likely same helper; verify live function vs local file. |
| `20261121123717` | `customer_negotiation_view_realtime_67a` | Local **`20261121120000_customer_negotiation_view_realtime_67a.sql`** | Timestamp drift. |
| `20261122223932` | `customer_trip_notification_deliveries` | Local **`20270228120000_customer_trip_notification_deliveries.sql`** | Timestamp drift. |
| `20261217120000` | `shortfall_recovery_job_health` | Git objects exist (`0a662d658`, `c781c6406`, restore `ca950bd11`) but **not on `origin/main`**. `ca950bd11` is only on old `fix/google-pay-*` remotes. | Recover from those commits onto a review branch; do not apply (already remote). |
| `20261218120000` | `find_or_create_customer_activate_when_phone_verified` | Same as above (`8b5199947`, `ca950bd11`). | Recover from git objects; already remote. |
| `20261219120000` | `payout_item_provider_sync_forward_only` | Git `4296b9050` (`.sql` + `.NOTES.md`). Not on `origin/main`. | Recover from git objects. |
| `20261220120000` | `economic_date_partial_capture_non_destructive_release` | Git `4296b9050`. Not on `origin/main`. | Recover from git objects. |
| `20261223140000` | `ride_offer_realtime_health_mk261026001` | Git `df44de8c6`. Not on `origin/main`. | Recover from git objects. |
| `20261227190000` | `app_support_live_chat_close_policies` | Git `220ae70cc`. Not on `origin/main`. | Recover from git objects. |
| `20261228193000` | `admin_rider_status_keep_session_for_banner` | Git `6530b3de3`. Not on `origin/main`. | Recover from git objects. |
| `20261228194500` | `customers_realtime_for_restriction_banner` | Git `44e3baef8`. Not on `origin/main`. | Recover from git objects. |
| `20270311150000` | `driver_standards_timing_shadow_instrumentation` | Git `0b7beffea`. Not on `origin/main`. | Recover from git objects. |
| `20270313120000` | `fare_negotiation_binding_counter_rebroadcast_gross` | Git `9353763e5` / later. **Ambiguous:** another commit used this timestamp for scheduled booking fee, then **renumbered** (`628de886`). Live **name** is fare-negotiation, not scheduled fee. | Restore **only** the fare-negotiation file under this version. Scheduled fee is a different live version. |

## Local-only versions (files on `origin/main`, no remote row)

Do **not** `db push` these until each is classified as (a) already applied under a **different** remote timestamp, or (b) genuinely unapplied.

Notable pairs already identified above: `20270226170000`, `20270227130000`, `20261119161411`, `20261119180000`, `20261119214719`, `20270227180000`, `20270227190000`, `20261120214810`, `20261121120000`, `20270228120000`.

Remaining local-only stamps (confirm individually before any apply):  
`20261106120000` (duplicate local row in CLI list), `20261125160000`, `2026112616–190000`, `20261127190000`, `20261208103000`, `20270227090000`, `20270227130000` (paired), `20270228120000` (paired), `20270301220000`, `2027030412–140000`, `2027030524–270000`, `20270306100000`, `20270308130000`, `2027031012/14/15/151/16/161000`.

## Recovery rules (do not skip)

1. Copy a git blob into `supabase/migrations/<remote_version>_<live_name>.sql` only after `schema_migrations.statements` (or live `pg_get_functiondef`) matches that blob.
2. Never `migration repair --status applied` for a version whose file is still missing or mismatched.
3. Never `repair --status reverted` on production history.
4. Never invent a new SQL body to “satisfy” the CLI.
5. Treat this as **platform deployment integrity**, independent of Customer nearby-map OTA.

## Blocker for `supabase db push --linked`

CLI refuses the whole push while any remote version is absent from the local directory. Nearby-map SQL was applied with `db query` + one targeted repair; **the rest of this register remains open**.
