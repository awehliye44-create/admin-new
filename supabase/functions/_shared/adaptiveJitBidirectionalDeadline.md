# Adaptive JIT bidirectional sticky deadline (MK-261213-002)

Backend-only correction. No Customer/Driver OTA.

## Problem

Sticky reconcile was earlier-only. Trip MK-261213-002 armed at 19:42 while a fresh 4-minute road ETA implied activate_at ≈ 20:18 (~36 minutes unnecessary lead).

## Policy

- **Formula unchanged:** `scheduled_at − 5 − ETA − buffer(3 local / 5 long)`.
- **Pull earlier:** immediate (≥2 min oscillation tolerance); no confirm delay.
- **Postpone later:** only when `global_dispatch_settings.jit_adaptive_postpone_enabled = true` **and** all safety gates pass (pre-arm, same identity, fresh GPS, reliable `route_cache` road ETA — cache HIT or fresh Google MISS — two consecutive CAS-guarded confirms ≥45s apart, conservative `min` candidate).
- **Due / armed:** never postpone; never wait for a second sample when the stored deadline is already due.
- **Stale arm:** before exclusive arm, re-read `scheduled_jit_activate_at`; skip if another worker postponed it into the future.
- **Flag default:** `false` (earlier-only).

## Rollback when flag turns OFF

`scheduled_jit_pre_postpone_activate_at` stores the sticky deadline from before the first successful postpone. Disabling the flag restores that earlier deadline (CAS on current `scheduled_jit_activate_at`) and clears pending confirmation. Jobs never remain on an unsafe postponed-later deadline after flag-off.

## Deployment sequence (explicit approval required)

1. Apply migration `20270314120000_adaptive_jit_postpone_confirmation.sql`.
2. Deploy Edge `scheduled-dispatch` (and any shared bundle that includes the SSOT).
3. Leave `jit_adaptive_postpone_enabled = false`; smoke earlier-only.
4. Enable flag for controlled rollout.
5. Disable flag to roll back postponement (auto-restores pre-postpone stickies).

## Audit

Structured `SCHEDULED_JIT_ADAPTIVE_DEADLINE` logs only on material moves (`initial`, `basis_reset`, `pulled_earlier`, `postpone_pending`, `postponed`, `postpone_reset`, `flag_off_rollback`) — not every blocked monitoring tick.

## Migration timestamp

Filename uses `20270314*` because this repo’s canonical chain already continues through `20270313*`. It is sequential ordering, not a calendar date of March 2027.
