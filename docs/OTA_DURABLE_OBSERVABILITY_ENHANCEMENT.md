# Enhancement — Durable OTA observability (Admin pointer)

**ID:** `ENH-OTA-DURABLE_OBSERVABILITY`  
**Status:** Tracked enhancement — **do not implement during Customer store review**  
**Canonical spec:** `onecab-driver-native` → `docs/OTA_DURABLE_OBSERVABILITY_ENHANCEMENT.md`

## Admin UI plan (when opened)

- Surface OTA lifecycle on **existing** Driver Details and Customer Details sheets only
- Show loaded vs available vs downloaded/pending vs failed, with timestamps and exact runtime compatibility
- No new top-level Admin OTA pages
- Read from durable `*_active_devices` fields populated by existing client bind pathways (no Admin-side polling storms)

## Non-negotiables

- Do not trigger client reload, force-quit, or workflow interruption from Admin
- Cold-start-only activation policy remains owned by Driver/Customer clients
