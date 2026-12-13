/**
 * Lock: Admin → Alert Sounds → Customer App Events exposes every key in the
 * backend Customer alert-sound contract (incl. independent Payment Status and
 * Campaign / Celebration Heads-Up). Admin is the single configuration source
 * for every Customer heads-up sound.
 *
 * If this fails, fix the code — never delete or soften the lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CUSTOMER_EVENT_TYPES, DRIVER_EVENT_TYPES } from '@/hooks/useAlertSounds';

const ROOT = path.join(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('customerAlertSoundAdminEventsLock', () => {
  it('exposes the nine Customer keys from the backend contract', () => {
    const contract = read('supabase/functions/_shared/customerAlertSoundContract.ts');
    const block = contract.slice(
      contract.indexOf('export const CUSTOMER_ALERT_SOUND_KEYS = ['),
      contract.indexOf('] as const;'),
    );
    const contractKeys = [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
    const adminKeys = CUSTOMER_EVENT_TYPES.map((e) => e.value).slice().sort();
    expect(adminKeys).toEqual(contractKeys);
    expect(adminKeys).toContain('payment_status');
    expect(adminKeys).toContain('campaign_heads_up');
    expect(CUSTOMER_EVENT_TYPES.find((e) => e.value === 'payment_status')?.label).toBe('Payment Status');
    expect(CUSTOMER_EVENT_TYPES.find((e) => e.value === 'campaign_heads_up')?.label).toBe(
      'Campaign / Celebration Heads-Up',
    );
  });

  it('keeps Driver Admin rows at New Ride Offer + Universal Notification and Customer assignable', () => {
    expect(DRIVER_EVENT_TYPES.map((e) => e.value)).toEqual([
      'new_ride_offer',
      'message_received',
    ]);
    expect(DRIVER_EVENT_TYPES.find((e) => e.value === 'message_received')?.label).toBe(
      'Universal Notification',
    );
    expect(DRIVER_EVENT_TYPES.map((e) => e.value)).not.toContain('trip_cancelled');
    const page = read('src/pages/AlertSounds.tsx');
    // Existing uploads (customer or global) must be offered for every Customer row.
    expect(page).toMatch(/s\.target_app === changeTarget\.app \|\| s\.target_app === 'global'/);
    expect(page).toContain('CUSTOMER_EVENT_TYPES.map(');
    // Saved assignment ≠ device application (Admin visibility lock).
    expect(page).toContain('Saved assignment');
    expect(page).toContain('Device application');
    expect(page).toContain('DeviceSyncBadge');
    expect(page).toContain('Saved');
    expect(page).toContain('Saved does not mean every handset already plays that WAV');
    expect(page).toContain('Awaiting device sync');
    const hook = read('src/hooks/useAlertSounds.ts');
    expect(hook).toMatch(/onConflict:\s*'target_app,event_type'/);
    expect(hook).toContain('customer_alert_sound_device_status');
    expect(hook).toContain('summariseCustomerDeviceSync');
    expect(hook).toContain('DRIVER_UNIVERSAL_NOTIFICATION_COMPAT_ALIASES');
    expect(hook).toContain('trip_cancelled');
  });
});
