import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Suspended / disabled (e.g. scam) customers must be deletable from Admin
 * without unsuspend-first. Delete must go through admin-delete-account.
 */
const ROOT = resolve(__dirname, '../../..');

function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), 'utf8');
}

describe('admin suspended/disabled rider delete lock', () => {
  it('Riders list exposes Delete for active, suspended and disabled', () => {
    const page = read('src/pages/Riders.tsx');
    expect(page).toMatch(/rider\.rider_status === 'suspended'/);
    expect(page).toMatch(/rider\.rider_status === 'disabled'/);
    expect(page).toMatch(
      /rider\.rider_status === 'active' \|\|[\s\S]*rider\.rider_status === 'suspended' \|\|[\s\S]*rider\.rider_status === 'disabled'/,
    );
    expect(page).toMatch(/openActionDialog\(rider, 'delete'\)/);
    expect(page).toMatch(/invokeAdminDeleteAccount/);
  });

  it('Rider details Delete uses admin-delete-account for suspended/disabled too', () => {
    const dialog = read('src/components/riders/RiderDetailsDialog.tsx');
    expect(dialog).toMatch(/invokeAdminDeleteAccount/);
    expect(dialog).toMatch(
      /rider\.rider_status === 'active' \|\|[\s\S]*rider\.rider_status === 'suspended' \|\|[\s\S]*rider\.rider_status === 'disabled'/,
    );
    expect(dialog).not.toMatch(
      /adminPageMutate\([\s\S]*rider_status:\s*newStatus/,
    );
  });

  it('Edge minimise path does not require rider_status=active', () => {
    const edge = read('supabase/functions/admin-delete-account/index.ts');
    expect(edge).toMatch(/admin_minimise_deleted_customer/);
    expect(edge).not.toMatch(/rider_status\s*===\s*['"]active['"]/);
    expect(edge).not.toMatch(/rider_status\s*!==\s*['"]active['"]/);
  });
});
