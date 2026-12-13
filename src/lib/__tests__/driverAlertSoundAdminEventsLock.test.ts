/**
 * Lock: Admin → Alert Sounds → Driver App Events exposes exactly two
 * configurable rows (New Ride Offer + Universal Notification) while keeping
 * legacy `trip_cancelled` mirrored for older Driver binaries.
 *
 * Customer App Events must remain untouched by this simplify.
 *
 * If this fails, fix the code — never delete or soften the lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_EVENT_TYPES,
  DRIVER_EVENT_TYPES,
  DRIVER_UNIVERSAL_NOTIFICATION_COMPAT_ALIASES,
} from '@/hooks/useAlertSounds';

const ROOT = path.join(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('driverAlertSoundAdminEventsLock', () => {
  it('exposes exactly two Driver Admin event rows', () => {
    expect(DRIVER_EVENT_TYPES).toHaveLength(2);
    expect(DRIVER_EVENT_TYPES.map((e) => e.value)).toEqual([
      'new_ride_offer',
      'message_received',
    ]);
    expect(DRIVER_EVENT_TYPES[0]?.label).toBe('New Ride Offer');
    expect(DRIVER_EVENT_TYPES[1]?.label).toBe('Universal Notification');
  });

  it('mirrors Universal Notification onto legacy trip_cancelled without deleting the key', () => {
    expect([...DRIVER_UNIVERSAL_NOTIFICATION_COMPAT_ALIASES]).toEqual([
      'trip_cancelled',
    ]);
    const hook = read('src/hooks/useAlertSounds.ts');
    expect(hook).toContain("event_type === 'message_received'");
    expect(hook).toContain('DRIVER_UNIVERSAL_NOTIFICATION_COMPAT_ALIASES');
    // Do not hard-delete trip_cancelled mappings in the Admin remove path as SSOT.
    expect(hook).not.toMatch(/delete\(\).*trip_cancelled/);
  });

  it('does not shrink or rename Customer App Events', () => {
    expect(CUSTOMER_EVENT_TYPES.map((e) => e.value)).toEqual([
      'driver_assigned',
      'driver_arrived',
      'trip_started',
      'trip_completed',
      'trip_cancelled',
      'message_received',
      'payment_status',
      'general_notification',
      'campaign_heads_up',
    ]);
  });

  it('never equates Driver Saved with Device application', () => {
    const page = read('src/pages/AlertSounds.tsx');
    expect(page).toContain('Awaiting device sync');
    expect(page).toContain('Saved ≠ applied');
    const hook = read('src/hooks/useAlertSounds.ts');
    expect(hook).toContain('driver_alert_sound_device_status');
    expect(hook).toContain('driverDeviceStatusRows');
  });
});
