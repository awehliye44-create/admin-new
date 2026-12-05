/**
 * LOCK — compliance SSOT must not call service_role-only resolve_current_vehicle_id
 * under security_invoker (authenticated hydrate 42501).
 * Fix code — never re-grant authenticated EXECUTE or wrap in SECURITY DEFINER.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('compliance SSOT inline current vehicle lock', () => {
  const revoke = read(
    'supabase/migrations/20270308150000_security_advisor_edge_internal_orphan_execute_lock.sql',
  );
  const fix = read(
    'supabase/migrations/20270309100000_compliance_ssot_inline_current_vehicle.sql',
  );

  it('keeps resolve_current_vehicle_id service_role-only after security advisor revoke', () => {
    expect(revoke).toContain('resolve_current_vehicle_id');
    expect(revoke).toMatch(
      /REVOKE ALL ON FUNCTION public\.resolve_current_vehicle_id\(uuid\) FROM authenticated/,
    );
    expect(revoke).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.resolve_current_vehicle_id\(uuid\) TO service_role/,
    );
  });

  it('recreates compliance SSOT with security_invoker and inline vehicles subquery', () => {
    expect(fix).toContain('CREATE OR REPLACE VIEW public.driver_document_compliance_ssot');
    expect(fix).toContain('security_invoker = true');
    expect(fix).toContain('FROM public.vehicles v');
    expect(fix).toContain("NOT IN ('archived', 'available_in_fleet')");
    expect(fix).toContain('LIMIT 1');
  });

  it('does not call resolve_current_vehicle_id from the view body', () => {
    const viewBody = fix.slice(
      fix.indexOf('CREATE OR REPLACE VIEW public.driver_document_compliance_ssot'),
      fix.indexOf('COMMENT ON VIEW public.driver_document_compliance_ssot'),
    );
    expect(viewBody).not.toMatch(/resolve_current_vehicle_id\s*\(/);
  });

  it('does not restore authenticated EXECUTE or invent a DEFINER wrapper', () => {
    expect(fix).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.resolve_current_vehicle_id\(uuid\) TO authenticated/,
    );
    expect(fix).not.toMatch(/CREATE OR REPLACE FUNCTION[\s\S]*SECURITY DEFINER/);
    expect(fix).toMatch(
      /REVOKE ALL ON FUNCTION public\.resolve_current_vehicle_id\(uuid\) FROM authenticated/,
    );
    expect(fix).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.resolve_current_vehicle_id\(uuid\) TO service_role/,
    );
  });
});
