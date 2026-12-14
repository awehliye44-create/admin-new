# Unrecovered migrations — bounded investigation (2026-12-14)

No fabricated SQL. No re-apply.

## `20261106194500` — `hotfix_digital_payment_gate_enum_cast`
- Classification: **HISTORICAL_ARTIFACT_UNAVAILABLE**
- Functional risk: `NO_MISSING_SURFACE_IN_PROBE_BUT_NO_ORIGINAL_SQL`
- Blocks readiness alone: **False**
- Note: Original SQL not found in git/docs. Enum/function probe records current surface only — not byte-level recovery.

## `20261120215141` — `bug59_no_show_eligibility_helper`
- Classification: **HISTORICAL_ARTIFACT_UNAVAILABLE**
- Functional risk: `HELPER_SURFACE_PRESENT_NO_ORIGINAL_SQL`
- Blocks readiness alone: **False**
- Note: No original migration file. Current no_show* RPCs listed; eligibility helper name match=True

## `20261214083026` — `dbf63120-9656-467d-9a14-c187780c7423`
- Classification: **HISTORICAL_ARTIFACT_UNAVAILABLE**
- Functional risk: `NO_OPEN_FUNCTIONAL_GAP_IN_PROBE`
- Blocks readiness alone: **False**
- Note: Studio UUID has no recoverable git file; statements column shows vehicle compliance summary RPC. Live function matches signature + key markers. Still HISTORICAL_ARTIFACT_UNAVAILABLE for original file provenance — does not block readiness alone.

