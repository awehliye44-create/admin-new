// Admin delete account — anonymise, mark deleted and detach a role profile
// (driver or customer) from Auth. If the user has no remaining role profiles,
// also delete the underlying Supabase Auth user so the old login is gone and
// the person can sign up again. Always signs the user out of every device and
// resolves the profile's pending account_deletion support request. Trip,
// payment, invoice, wallet, payout, verification and safety records are
// retained (see step 5).
//
// Body: { target: 'driver' | 'customer', profile_id: string, reason?: string }
//
// Auth: caller must be an authenticated admin (verified via user_roles).
// Idempotent for already soft-deleted profiles.

import { createClient } from 'npm:@supabase/supabase-js@2.57.2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

type DeleteTarget = 'driver' | 'customer';

/** Matches the pending-request unique indexes on support_conversations. */
const PENDING_DELETION_STATUSES = ['open', 'waiting'];

const ACTIVE_TRIP_STATUSES = [
  'searching',
  'broadcasting',
  'offered',
  'assigned',
  'driver_en_route',
  'arrived',
  'in_progress',
  'waiting',
  'scheduled',
  'confirmed',
];

interface DeleteBody {
  target: DeleteTarget;
  profile_id: string;
  reason?: string;
  /** Optional repair hint when profile.user_id was already nulled. */
  auth_user_id?: string;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function fail(
  status: number,
  code: string,
  error: string,
  details: Record<string, unknown> = {},
) {
  return jsonResponse({ ok: false, code, error, ...details }, status);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
  }

  const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
  const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    return fail(500, 'SERVER_MISCONFIGURED', 'Server misconfiguration');
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    return fail(401, 'MISSING_AUTH', 'Missing Authorization header');
  }

  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });

  const {
    data: { user: caller },
    error: callerErr,
  } = await userClient.auth.getUser();

  if (callerErr || !caller) {
    return fail(401, 'INVALID_SESSION', 'Invalid session');
  }

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: roleRow, error: roleErr } = await admin
    .from('user_roles')
    .select('role')
    .eq('user_id', caller.id)
    .eq('role', 'admin')
    .maybeSingle();

  if (roleErr) {
    return fail(500, 'ROLE_LOOKUP_FAILED', 'Role lookup failed');
  }
  if (!roleRow) {
    return fail(403, 'FORBIDDEN', 'Forbidden: admin role required');
  }

  let body: DeleteBody;
  try {
    body = (await req.json()) as DeleteBody;
  } catch {
    return fail(400, 'INVALID_JSON', 'Invalid JSON body');
  }

  const { target, profile_id, reason, auth_user_id: authUserIdHint } = body || {};
  if (!target || (target !== 'driver' && target !== 'customer')) {
    return fail(400, 'INVALID_TARGET', 'target must be "driver" or "customer"');
  }
  if (!profile_id || typeof profile_id !== 'string') {
    return fail(400, 'MISSING_PROFILE_ID', 'profile_id is required');
  }

  const profileTable = target === 'driver' ? 'drivers' : 'customers';
  const statusColumn = target === 'driver' ? 'driver_status' : 'rider_status';
  const targetRole = target; // user_roles.role matches 'customer' | 'driver'
  const { data: profile, error: profileErr } = await admin
    .from(profileTable)
    .select(`id, user_id, deleted_at, ${statusColumn}`)
    .eq('id', profile_id)
    .maybeSingle();

  if (profileErr) {
    return fail(500, 'PROFILE_LOAD_FAILED', `Failed to load ${target}: ${profileErr.message}`);
  }
  if (!profile) {
    return fail(404, 'PROFILE_NOT_FOUND', `${target} not found`);
  }

  const profileRow = profile as {
    id: string;
    user_id: string | null;
    deleted_at: string | null;
    [key: string]: unknown;
  };
  const alreadySoftDeleted =
    !!profileRow.deleted_at || profileRow[statusColumn] === 'deleted';

  let targetUserId = profileRow.user_id;
  const profileColumn = target === 'driver' ? 'driver_id' : 'customer_id';

  // Recover orphaned Auth after a prior partial delete (profile minimised /
  // user_id nulled while user_roles still blocked auth.admin.deleteUser).
  if (alreadySoftDeleted && !targetUserId) {
    if (typeof authUserIdHint === 'string' && authUserIdHint.length > 0) {
      targetUserId = authUserIdHint;
    } else {
      const { data: auditRows } = await admin
        .from('audit_logs')
        .select('user_id, details')
        .eq('event_type', `${target}_account_deleted`)
        .order('created_at', { ascending: false })
        .limit(25);
      const match = (auditRows ?? []).find((row: { user_id: string | null; details: unknown }) => {
        const details = (row.details ?? {}) as Record<string, unknown>;
        return details.profile_id === profile_id && typeof row.user_id === 'string' && row.user_id.length > 0;
      });
      if (match?.user_id) {
        targetUserId = match.user_id;
      }
    }

    if (!targetUserId) {
      const { data: leftover } = await admin
        .from('support_conversations')
        .select('id')
        .eq('category', 'account_deletion')
        .in('status', PENDING_DELETION_STATUSES)
        .eq(profileColumn, profile_id);
      const leftoverIds = (leftover ?? []).map((r: { id: string }) => r.id);
      if (leftoverIds.length > 0) {
        await admin
          .from('support_conversations')
          .update({ status: 'resolved', resolved_at: new Date().toISOString() })
          .in('id', leftoverIds);
      }
      return jsonResponse({
        ok: true,
        success: true,
        idempotent: true,
        target,
        profile_id,
        profile_mode: 'soft_deleted',
        auth_user_deleted: true,
        sessions_revoked: true,
        deletion_requests_resolved: leftoverIds.length,
        message: 'Account already deleted',
      });
    }
  }

  if (!targetUserId) {
    return fail(422, 'NO_AUTH_USER', `${target} has no linked auth user`, {
      profile_id,
      already_soft_deleted: alreadySoftDeleted,
    });
  }

  if (target === 'customer' && !alreadySoftDeleted) {
    const { count: activeTripCount, error: tripErr } = await admin
      .from('trips')
      .select('id', { count: 'exact', head: true })
      .eq('passenger_id', profile_id)
      .in('status', ACTIVE_TRIP_STATUSES);
    if (tripErr) {
      return fail(500, 'ACTIVE_TRIP_CHECK_FAILED', tripErr.message);
    }
    if ((activeTripCount ?? 0) > 0) {
      return fail(
        409,
        'ACTIVE_TRIPS_BLOCK_DELETION',
        `Cannot delete customer while ${activeTripCount} active or scheduled trip(s) remain. Complete or cancel them first.`,
        { active_trip_count: activeTripCount },
      );
    }
  }

  const { data: pendingDeletionRows, error: pendingDeletionErr } = await admin
    .from('support_conversations')
    .select('id')
    .eq('category', 'account_deletion')
    .in('status', PENDING_DELETION_STATUSES)
    .eq(profileColumn, profile_id);
  if (pendingDeletionErr) {
    return fail(
      500,
      'DELETION_REQUEST_LOAD_FAILED',
      `Failed to load deletion requests: ${pendingDeletionErr.message}`,
    );
  }
  const pendingDeletionIds = (pendingDeletionRows ?? []).map((row: { id: string }) => row.id);

  // 5. Remove the role profile.
  // Drivers: soft-delete + detach Auth.
  // Customers: minimise + detach Auth (never hard-delete — blocked by
  // booking_payment_quotes / customer_receivables; cascades wallets/feedback).
  const profileMode = 'soft_deleted' as const;

  if (!alreadySoftDeleted) {
    if (target === 'driver') {
      const { error: softErr } = await admin
        .from('drivers')
        .update({
          user_id: null,
          deleted_at: new Date().toISOString(),
          driver_status: 'deleted',
          is_online: false,
          first_name: 'Deleted',
          last_name: 'Driver',
          email: `deleted+${profile_id}@onecab.invalid`,
          phone: `deleted:${profile_id}`,
          profile_photo_url: null,
          residential_address: null,
          postcode: null,
        })
        .eq('id', profile_id);

      if (softErr) {
        return fail(
          500,
          'DRIVER_SOFT_DELETE_FAILED',
          `Failed to soft-delete driver profile: ${softErr.message}`,
        );
      }
    } else {
      const { error: minimiseErr } = await admin.rpc('admin_minimise_deleted_customer', {
        p_customer_id: profile_id,
      });

      if (minimiseErr) {
        const msg = minimiseErr.message || 'unknown';
        const code = /active|trip|rider_status/i.test(msg)
          ? 'CUSTOMER_STATUS_BLOCKED'
          : 'CUSTOMER_MINIMISE_FAILED';
        return fail(500, code, `Failed to delete customer profile: ${msg}`);
      }
    }
  }

  try {
    await admin.from('customer_push_tokens').delete().eq('user_id', targetUserId);
  } catch (pushErr) {
    console.warn('ADMIN_DELETE_PUSH_TOKEN_CLEANUP_FAILED', JSON.stringify({
      user_id: targetUserId,
      error: pushErr instanceof Error ? pushErr.message : 'unknown',
    }));
  }
  try {
    await admin.from('push_tokens').delete().eq('user_id', targetUserId);
  } catch {
    // optional
  }
  try {
    await admin.from('push_subscriptions').delete().eq('user_id', targetUserId);
  } catch {
    // optional
  }

  // Drop the role we just deleted. Leaving user_roles.customer/driver behind
  // made hasOtherProfiles true and skipped Auth delete (CU088 partial delete).
  const { error: roleCleanupErr } = await admin
    .from('user_roles')
    .delete()
    .eq('user_id', targetUserId)
    .eq('role', targetRole);
  if (roleCleanupErr) {
    return fail(
      500,
      'ROLE_CLEANUP_FAILED',
      `Profile soft_deleted, but failed to clear ${targetRole} role: ${roleCleanupErr.message}`,
      {
        profile_deleted: true,
        profile_mode: profileMode,
        auth_user_deleted: false,
        auth_user_id: targetUserId,
      },
    );
  }

  const [{ count: remainingDrivers }, { count: remainingCustomers }] =
    await Promise.all([
      admin.from('drivers').select('id', { count: 'exact', head: true }).eq('user_id', targetUserId),
      admin.from('customers').select('id', { count: 'exact', head: true }).eq('user_id', targetUserId),
    ]);

  const { count: remainingRoles } = await admin
    .from('user_roles')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', targetUserId);

  const hasOtherProfiles =
    (remainingDrivers ?? 0) > 0 ||
    (remainingCustomers ?? 0) > 0 ||
    (remainingRoles ?? 0) > 0;

  let authUserDeleted = false;

  if (!hasOtherProfiles) {
    const { error: delAuthErr } = await admin.auth.admin.deleteUser(targetUserId);
    if (delAuthErr) {
      const msg = delAuthErr.message || '';
      // Idempotent: Auth already gone after a prior successful delete.
      const alreadyGone = /user not found|not found/i.test(msg);
      if (!alreadyGone) {
        return fail(
          500,
          'AUTH_DELETE_FAILED',
          `Profile soft_deleted, but failed to remove auth user: ${msg}`,
          {
            profile_deleted: true,
            profile_mode: profileMode,
            auth_user_deleted: false,
            auth_user_id: targetUserId,
          },
        );
      }
    }
    authUserDeleted = true;
  }

  let sessionsRevoked = authUserDeleted;
  let sessionsRevokedCount: number | null = null;
  if (!authUserDeleted) {
    const { data: revoked, error: revokeErr } = await admin.rpc('admin_revoke_user_sessions', {
      p_user_id: targetUserId,
    });
    if (revokeErr) {
      console.warn('ADMIN_DELETE_SESSION_REVOKE_FAILED', JSON.stringify({
        user_id: targetUserId,
        error: revokeErr.message,
      }));
    } else {
      sessionsRevoked = true;
      sessionsRevokedCount = typeof revoked === 'number' ? revoked : null;
    }
  }

  let deletionRequestsResolved = 0;
  if (pendingDeletionIds.length > 0) {
    const { error: resolveErr } = await admin
      .from('support_conversations')
      .update({ status: 'resolved', resolved_at: new Date().toISOString() })
      .in('id', pendingDeletionIds);
    if (resolveErr) {
      console.warn('ADMIN_DELETE_REQUEST_RESOLVE_FAILED', JSON.stringify({
        conversation_ids: pendingDeletionIds,
        error: resolveErr.message,
      }));
    } else {
      deletionRequestsResolved = pendingDeletionIds.length;
    }
  }

  await admin.from('audit_logs').insert({
    event_type: `${target}_account_deleted`,
    user_id: targetUserId,
    details: {
      profile_id,
      target,
      reason: reason ?? null,
      profile_mode: profileMode,
      auth_user_deleted: authUserDeleted,
      remaining_drivers: remainingDrivers ?? 0,
      remaining_customers: remainingCustomers ?? 0,
      remaining_roles: remainingRoles ?? 0,
      sessions_revoked: sessionsRevoked,
      sessions_revoked_count: sessionsRevokedCount,
      deletion_request_ids: pendingDeletionIds,
      deletion_requests_resolved: deletionRequestsResolved,
      deleted_by: caller.id,
    },
  });

  return jsonResponse({
    ok: true,
    success: true,
    target,
    profile_id,
    profile_mode: profileMode,
    auth_user_deleted: authUserDeleted,
    sessions_revoked: sessionsRevoked,
    deletion_requests_resolved: deletionRequestsResolved,
    remaining_profiles: {
      drivers: remainingDrivers ?? 0,
      customers: remainingCustomers ?? 0,
    },
  });
});
