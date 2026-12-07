# SEC-2026-12-07-01 — Controller decision document (UK GDPR Articles 33 / 34)

Prepared 2026-12-07 for the controller (ONECAB owner). This document supplies evidence and reasoning; **it does not
make the decision.** Full record: `2026-12-07_unauthenticated_edge_functions_diag_wa-book-token.md`.
No tokens, secrets, phone numbers or personal data are included.

## A. Confirmed security exposure (fact)

| | `diag` | `wa-book-token` |
|---|---|---|
| Exposure | unauthenticated HTTPS endpoint returning the 10 most recent rows of `ride_offers`, `trips`, `drivers` (UUIDs, status, timestamps, driver online/approval flags) | unauthenticated HTTPS endpoint minting a validly signed WhatsApp `book` continuation token for any caller-chosen `wa_id` |
| Window | 2026-07-20 15:40 → 2026-12-07 10:29 UTC (140 days) | 2026-09-15 04:54 → 2026-12-07 10:53 UTC (83 days); material window for the account-attribution vector 2026-11-21 → 2026-12-07 (16 days) |
| Live at discovery | yes — probe HTTP 200 at 10:28 UTC | yes — probe HTTP 200 at 10:41 UTC |
| Personal data involved | pseudonymous identifiers of drivers and customers + driver operational status (personal data under UK GDPR Art. 4(1)/(5) because ONECAB can link them) | none returned by the endpoint; downstream effect could attribute a booking to a registered customer's account and send WhatsApp messages to a number the attacker already knew |

## B. Confirmed unauthorised access

**None confirmed.** In the only period for which provider logs exist (2026-11-30 → retirement, 7 days) there were
zero invocations of either function apart from the operator's probes on 2026-12-07.

## C. Potential impact (if the exposure had been exploited in the unlogged period)

- `diag`: disclosure of which drivers were online/approved and of trip/offer identifiers at polling time; building a
  driver activity timeline. No names, contact details, locations, addresses or payment data were reachable.
- `wa-book-token`: (i) creating a guest booking attributed to an existing customer account whose mobile number the
  attacker knew — the booking's WhatsApp messages would reach that customer; payment required the attacker's own
  card; the customer's funds and saved cards were never reachable; (ii) one templated WhatsApp message per number via
  the out-of-area notifier. Reading, tracking, editing or cancelling another customer's existing booking was **not**
  possible with a forged token (exact stored-token binding).
- Database corroboration (read-only): in the material window exactly one WhatsApp booking session exists and it
  created a *new* guest account; no booking under a pre-existing account; all 9 WhatsApp conversations were initiated
  by genuine inbound messages; no out-of-area notifications recorded.

## D. Evidence limitations

- Provider function logs: **7-day retention**. 133 of 140 days (diag) and 76 of 83 days (wa-book-token) have no
  access record of any kind. The functions wrote no application-side audit rows.
- Therefore unauthorised access in those periods can be neither confirmed nor excluded. Database corroboration
  (C) covers the full window for the *account-attribution* effect, because that effect would have left rows.

## E. Containment (complete, verified)

- Both functions deleted 2026-12-07 (10:29 / 10:53 UTC) via the controlled retirement procedure; endpoint 404 and
  provider API 404 verified; publisher refuses re-publication of retired slugs; detection now alerts if a retired slug
  reappears.
- Forged `book` tokens: strict-expiry consumers reject every token minted before retirement from **12:53 UTC**
  (2 h TTL); the remaining consumers never accepted forged tokens (see record §2.2). 12:53 UTC is a **calculated**
  deadline. Checks **observed 12:21–12:35 UTC** (record §5a, before the deadline): retired artifact TTL fixed at
  7 200 s, slug absent, only operator probes of the slug after awareness (3, all `curl`, London), all five consumers
  enumerated. Checks **observed 13:30–13:34 UTC** (record §5b, after the deadline): 0 consumer requests 12:53:51 →
  13:33:55, 0 sessions / 0 trips / 0 token-bearing sessions since awareness.
- Permanent remediation (PR #153) **deployed 2026-12-07 13:59:18 UTC** (record §5c): dedicated signing key, fail-closed,
  issuance records with revocation enforced by every consumer, phone verification bound to inbound-WhatsApp issuance and
  the same customer. Legacy token acceptance ends **19:59:18 UTC** (bounded, code ceiling 2026-12-09). Residual R2–R4
  closed; R1 (retention gap 2026-09-15 → 2026-11-30) unchanged. End-of-window verification pending.
- All other unmanaged functions resolved the same day; zero unmanaged functions remain.

## F. Remaining risks

- Unknown historical access (D).
- Shared signing material between webhook verification and continuation tokens; stateless tokens without
  selective revocation — a permanent key-separation architecture is approved and in preparation on a review branch
  (not yet deployed).

## G. Reasons bearing on the notification decision (for the controller to weigh)

Supporting **non-notification** (Art. 33(1) "unless unlikely to result in a risk"):
- Data confirmed exposed is pseudonymous and low-sensitivity; no identity, contact, location, financial or
  special-category data.
- No evidence of any access; the one effect that would have left traces (account-attributed booking) demonstrably did
  not occur in the material window.
- Containment is complete and verified; residual exploitation is no longer possible.

Supporting **notification** or a conservative recording:
- Absence of logs for most of the window means "no access" cannot be demonstrated; the ICO expects the controller to
  assess likelihood, not certainty.
- Pseudonymous identifiers of drivers (workers) and customers are personal data; exposure lasted 140 days.
- Two separate unauthenticated functions indicate a control weakness (now addressed) rather than a one-off error.

Regardless of the decision, Art. 33(5) requires the facts, effects and remedial action to be **documented in the
internal breach register** — this record and the incident file satisfy that.

## H. Deadlines

- Awareness (earliest defensible): 2026-12-07 **10:28 UTC** (diag confirmed live) / 10:41 UTC (wa-book-token).
- Art. 33(1) 72-hour limit if notifying the ICO: **2026-12-10 10:28 UTC** (the controller may determine a later
  awareness time if "reasonable degree of certainty" about a breach is placed at a different moment; record the
  reasoning).
- Art. 34: communication to data subjects only if *high* risk is concluded; the evidence here does not indicate high
  risk, but that determination is the controller's.

## I. Decision (to be completed by the controller)

| Item | Decision | Date / signatory |
|---|---|---|
| Breach register entry created | ☐ | |
| Article 33 notification to ICO | ☐ yes ☐ no — reasons: | |
| Article 34 communication to data subjects | ☐ yes ☐ no — reasons: | |
| Awareness time adopted | | |
