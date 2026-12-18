- [x] Trip History record keeping: 24-month retention for bookings and their assignment/status history, finished-record lock with correction log, driver identity kept on each booking, and logged Export Records (CSV/PDF with date, driver ID, service area, status and council filters). 74 isolated database checks and 15 interface/export tests pass; live database changes applied. Signed-in screen check unavailable for user-managed Supabase.
- [ ] Owner decision: add an on-screen form for correcting a finished booking (the checked route and log exist; no screen yet).

# Roadmap — Roles & Permissions

- [x] Restored the Trip History vehicle registration, council verification and booking-register interface after the current app version lost the earlier licensing commits; 7 interface/export tests and 22 isolated database checks pass, with preserved trip records unchanged. Signed-in screen verification is unavailable for the user-managed Supabase project.

- [x] Fix the shared admin module-import recovery: retry failed downloads, scope reloads per route, and replace persistent crashes with a retry action. Six focused tests pass; a real-browser retry loaded the Service Areas component without errors. The signed-in preview disconnected during navigation, so the full signed-in screen remains unverified.

- [x] Verify trip-detail monitoring finding: later migration already restored signed-in lookup access; closed as stale.
- [x] Repair admin document replacements in place; reproduced the original failure, passed 21 isolated database assertions and 11 targeted upload tests, confirmed the live correction and lookup access, and resolved the document finding. Signed-in Add Documents and rider/driver lookup screens remain unverified because this user-managed Supabase project cannot provide a test session.

- [x] Exclude waiting-charge labels from no-show Trip History list/details, payment details and reconciliation; deploy lifecycle-fee guard; 43 focused tests pass. Recorded payments unchanged; signed-in screen verification unavailable for user-managed Supabase.

- [x] Correct MK-261128-003 waiting charge mislabelled as a promotion using shared display evidence; preserve recorded fares and payments.

- [x] Add Driver List and Vehicle List sidebar badges for pending document and vehicle submissions using existing page-authorized reads; tests and live query filters verified. Signed-in screen check unavailable for user-managed Supabase.

- [x] Stage 1 verification and publish
- [ ] Stage 1 live check by Owner (manual, by user)
- [x] Stage 2 read-only audit (docs/stage2-permissions-audit.md)
- [ ] Stage 2 implementation — blocked on user review of audit
- [ ] Stage 3 — Field-level masking (separate, after Stage 2)
- [ ] Investigate 21 legacy failing tests (docs/stage1-roles-release.md)

- [x] Fix fare display issue shown in user screenshot (image-79)
- [x] Security batch: call-masking report filter, invoice resend email logging
- [x] admin_page_select/mutate findings — accepted by user (staff-gated, allowlisted, bound values)
- [x] Driver Details: Add Documents / Approve / Reject / Re-reject in Documents tab
- [x] Verify and fix declined completion top-up fallback and payable snapshot parity; 65 focused regressions pass.
- [ ] Deploy the payment correction — uploads now measure under the limit (stop-workflow has only ~1.8 KB headroom); deploy the seven payment functions and confirm startup, then close the monitoring finding.
- [x] Driver Details: service-area mandatory/optional checklist only, one current vehicle; focused checks pass. Signed-in screen verification unavailable for external Supabase.
- [ ] Fix Chrome-blocked document viewing in Driver Details and vehicle review; verify PDF preview and downloads without weakening private file access.
- [ ] Make region deletion strictly permanent only when no service areas, drivers, or historical records remain; preserve Uganda and explain its blockers.
