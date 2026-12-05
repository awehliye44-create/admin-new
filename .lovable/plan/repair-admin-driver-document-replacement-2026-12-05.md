# Repair admin driver document replacement

## Verified findings
- **Driver and passenger lookups:** already corrected by a later migration. Both live functions allow signed-in callers, deny visitors, and retain caller-specific access checks. Monitoring finding `00a794bc-a4a0-5bad-aa19-e1d78be629dc` is closed as stale; no changes are needed.
- **Admin document replacement:** confirmed. The live admin upload function inserts a second current document when replacing a rejected/expired document or resubmitting the same side. The live trigger and unique index reject that insertion. Finding `4a8bba5a-984c-5caa-b58a-44b88d386b0d` remains open.

## Requested outcome
Staff with document-upload permission can replace eligible documents through the existing Add Documents dialog. Replacement stays pending review, with one current document per driver and type. Valid approved documents remain protected by the existing replacement rules.

## Implementation
1. Update only the admin document submission function through a new Supabase migration. Keep its existing authentication, active-staff, upload-permission, registration, storage-ownership, expiry and vehicle checks.
2. Replace the old superseding-document insertion branch with a locked in-place update of the existing current document. Insert only when no current document exists. Reset review fields, preserve staff attribution, and stamp the confirmed vehicle through the existing mechanism.
3. Update an existing same-side attachment in place, or add a missing side. Preserve the other side where it belongs to the same document/vehicle; never carry files from another vehicle into its replacement. Keep retry handling and synchronize the primary file.
4. Use the existing cleanup queue only for superseded files that are no longer referenced, respecting legal holds. Keep audit capture in the existing database triggers. Remove the replaced supersession branch and obsolete fallback from the new function definition rather than retaining alternative workflows.
5. Record the in-place admin submission rule in AGENTS.md and track this request in roadmap.md. No unrelated monitoring findings, permissions, screens or payment logic will be changed.

## Verification
- Add database regression tests alongside the existing isolated SQL tests for rejected replacement, expired replacement, same-side pending resubmission, adding the missing side, and first upload. Assert document identity and exactly one current row, the new attachment path and pending review status.
- Cover blocked replacement of a still-valid approved document, unauthorized staff, vehicle ownership/linking, retry handling, preservation of the other side, and legal-hold cleanup exclusion.
- Run the isolated tests and existing targeted admin upload tests. Verify the deployed function and access privileges after the migration.
- Exercise Add Documents with an authorized session if one is available, then reopen Driver Details to verify the saved file. Report any unavailable signed-in screen check explicitly.
- Resolve only the document finding as fixed after verification succeeds.

## Technical scope
This is a coordinated database function change, not a relaxed trigger or removed uniqueness rule. The driver submission function already provides the in-place pattern, but the admin path additionally handles staff permissions, selected vehicle ownership, replacement eligibility and attribution. These must remain intact while attachment replacement and cleanup are made consistent.

## Checked entry points
- **Rule:** an eligible replacement must save without creating a second current document; access must remain limited to the authorized person.
- Driver Details and Driver List both open the same Add Documents dialog. Its single-file and front/back flows all call `uploadSideAndSubmit`, which calls the affected admin submission function. All share the confirmed replacement failure; no separate screen rewrite is needed.
- The driver submission function already updates the logical document and same-side attachment in place, with storage cleanup and legal-hold checks. Its implementation was read; it does not have this second-current insertion branch for replacements.
- The current-document trigger and unique index enforce the one-current rule correctly. They remain unchanged.
- Both trip-details edge functions still use caller tokens; the live lookup functions now grant signed-in access and scope returned details to the caller's trips. No background job is part of these lookup or admin-upload entry points.
- This verification was based on source and live definitions/privileges, not a signed-in upload or rider/driver session.