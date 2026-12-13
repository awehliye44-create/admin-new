/**
 * Admin lock: account deletion requests.
 *
 * - At most one pending (open/waiting) account_deletion request per customer
 *   profile and per driver profile, enforced by partial unique indexes.
 * - Admin completes the deletion: admin-delete-account resolves the pending
 *   request and revokes every session for the user.
 * - Session revocation is service-role only.
 * - Customers are minimised (never hard-deleted) so payment quotes / receivables
 *   and related history survive (CU088 / booking_payment_quotes_customer_id_fkey).
 *
 * If this fails, fix the code — never delete or soften the lock.
 */
import { assert, assertMatch } from "https://deno.land/std@0.224.0/assert/mod.ts";

const root = new URL("../../", import.meta.url);
const read = (rel: string) => Deno.readTextFileSync(new URL(rel, root));

const migration = read("migrations/20261209120000_account_deletion_request_dedupe.sql");
const customerMinimise = read("migrations/20261209130000_customer_deletion_minimise.sql");
const adminDelete = read("functions/admin-delete-account/index.ts");

Deno.test("one pending account_deletion request per customer and per driver", () => {
  for (const column of ["customer_id", "driver_id"]) {
    assertMatch(
      migration,
      new RegExp(
        `CREATE UNIQUE INDEX[^;]*ON public\\.support_conversations \\(${column}\\)\\s*` +
          `WHERE category = 'account_deletion'\\s*AND status IN \\('open', 'waiting'\\)\\s*` +
          `AND ${column} IS NOT NULL;`,
      ),
    );
  }
});

Deno.test("session revocation is service-role only and deletes auth.sessions", () => {
  assertMatch(migration, /FUNCTION public\.admin_revoke_user_sessions\(p_user_id uuid\)[\s\S]*SECURITY DEFINER[\s\S]*SET search_path = ''/);
  assertMatch(migration, /DELETE FROM auth\.sessions WHERE user_id = p_user_id;/);
  assertMatch(migration, /REVOKE ALL ON FUNCTION public\.admin_revoke_user_sessions\(uuid\) FROM PUBLIC;/);
  assertMatch(migration, /REVOKE ALL ON FUNCTION public\.admin_revoke_user_sessions\(uuid\) FROM anon, authenticated;/);
  assertMatch(migration, /GRANT EXECUTE ON FUNCTION public\.admin_revoke_user_sessions\(uuid\) TO service_role;/);
});

Deno.test("admin-delete-account stays admin-only", () => {
  assertMatch(adminDelete, /\.eq\('role', 'admin'\)/);
  assertMatch(adminDelete, /Forbidden: admin role required/);
});

Deno.test("admin-delete-account resolves the pending request it completes", () => {
  assertMatch(adminDelete, /const PENDING_DELETION_STATUSES = \['open', 'waiting'\];/);
  const lookup = adminDelete.indexOf(".eq('category', 'account_deletion')");
  const profileDelete = adminDelete.indexOf("// 5. Remove the role profile.");
  assert(lookup > 0 && profileDelete > lookup, "pending requests must be read before the profile is removed");
  assertMatch(adminDelete, /status: 'resolved'/);
  assertMatch(adminDelete, /resolved_at:/);
});

Deno.test("admin-delete-account signs the user out everywhere", () => {
  assertMatch(adminDelete, /admin\.auth\.admin\.deleteUser\(targetUserId\)/);
  assertMatch(adminDelete, /admin_revoke_user_sessions/);
  assertMatch(adminDelete, /let sessionsRevoked = authUserDeleted;/);
});

Deno.test("admin-delete-account keeps the driver soft delete that retains payout history", () => {
  assertMatch(adminDelete, /driver_status: 'deleted'/);
  assert(!/from\('drivers'\)\s*\.delete\(\)/.test(adminDelete), "drivers must never be hard-deleted");
});

Deno.test("customers are minimised and detached, never hard-deleted", () => {
  assert(
    !/from\('customers'\)\s*\.delete\(\)/.test(adminDelete),
    "customers must never be hard-deleted (use admin_minimise_deleted_customer)",
  );
  assertMatch(adminDelete, /admin_minimise_deleted_customer/);
  assertMatch(customerMinimise, /ALTER TABLE public\.customers ALTER COLUMN user_id DROP NOT NULL;/);
  assertMatch(customerMinimise, /SET rider_status = 'deleted',[\s\S]*user_id = NULL,[\s\S]*phone = NULL,/);
  assertMatch(customerMinimise, /GRANT EXECUTE ON FUNCTION public\.admin_minimise_deleted_customer\(uuid\) TO service_role;/);
  assertMatch(customerMinimise, /REVOKE ALL ON FUNCTION public\.admin_minimise_deleted_customer\(uuid\) FROM anon, authenticated;/);
  const minimise = adminDelete.indexOf("admin_minimise_deleted_customer");
  const authDelete = adminDelete.indexOf("admin.auth.admin.deleteUser(targetUserId)");
  assert(minimise > 0 && authDelete > minimise, "customer must be detached before the Auth user is deleted");
});

Deno.test("admin-delete-account returns structured error codes (not opaque non-2xx)", () => {
  assertMatch(adminDelete, /ACTIVE_TRIPS_BLOCK_DELETION/);
  assertMatch(adminDelete, /AUTH_DELETE_FAILED/);
  assertMatch(adminDelete, /CUSTOMER_MINIMISE_FAILED/);
  assertMatch(adminDelete, /ROLE_CLEANUP_FAILED/);
  assertMatch(adminDelete, /idempotent: true/);
});

Deno.test("admin-delete-account clears push tokens before Auth delete", () => {
  assertMatch(adminDelete, /customer_push_tokens/);
  const push = adminDelete.indexOf("customer_push_tokens");
  const authDelete = adminDelete.indexOf("admin.auth.admin.deleteUser(targetUserId)");
  assert(push > 0 && authDelete > push, "push tokens must be cleared before Auth delete");
});

Deno.test("admin-delete-account removes the target user_roles row before Auth delete", () => {
  assertMatch(adminDelete, /\.from\('user_roles'\)\s*\.delete\(\)\s*\.eq\('user_id', targetUserId\)\s*\.eq\('role', targetRole\)/);
  const roleCleanup = adminDelete.indexOf(".eq('role', targetRole)");
  const authDelete = adminDelete.indexOf("admin.auth.admin.deleteUser(targetUserId)");
  assert(
    roleCleanup > 0 && authDelete > roleCleanup,
    "leaving user_roles.customer/driver blocks Auth delete (CU088)",
  );
});

Deno.test("idempotent path recovers orphaned Auth via audit_logs instead of false auth_user_deleted", () => {
  assertMatch(adminDelete, /event_type', `\$\{target\}_account_deleted`/);
  assertMatch(adminDelete, /auth_user_id/);
  const recover = adminDelete.indexOf("Recover orphaned Auth");
  const falseClaim = adminDelete.indexOf("Account already deleted");
  assert(recover > 0 && falseClaim > recover, "must attempt Auth recovery before claiming complete");
  assertMatch(adminDelete, /user not found\|not found/i);
});
