/**
 * Admin → admin-delete-account Edge invoke helper.
 * Surfaces structured Edge error bodies instead of the opaque
 * "Edge Function returned a non-2xx status code."
 */

import { FunctionsHttpError } from '@supabase/supabase-js';

import { supabase } from '@/integrations/supabase/client';

export type AdminDeleteAccountTarget = 'customer' | 'driver';

export type AdminDeleteAccountSuccess = {
  ok: true;
  success: true;
  target: AdminDeleteAccountTarget;
  profile_id: string;
  profile_mode: 'soft_deleted' | 'hard_deleted';
  auth_user_deleted: boolean;
  sessions_revoked?: boolean;
  deletion_requests_resolved?: number;
  idempotent?: boolean;
  message?: string;
  remaining_profiles?: { drivers: number; customers: number };
};

export type AdminDeleteAccountFailure = {
  ok: false;
  code: string;
  error: string;
  status?: number;
  details?: Record<string, unknown>;
};

async function readFunctionsErrorBody(
  error: unknown,
): Promise<{ error?: string; code?: string; [key: string]: unknown } | null> {
  if (!(error instanceof FunctionsHttpError)) return null;
  try {
    const body = (await error.context.json()) as {
      error?: string;
      code?: string;
      [key: string]: unknown;
    };
    return body ?? null;
  } catch {
    try {
      const text = await error.context.text();
      return text ? { error: text } : null;
    } catch {
      return null;
    }
  }
}

export async function invokeAdminDeleteAccount(input: {
  target: AdminDeleteAccountTarget;
  profileId: string;
  reason?: string | null;
}): Promise<AdminDeleteAccountSuccess | AdminDeleteAccountFailure> {
  const { data, error } = await supabase.functions.invoke('admin-delete-account', {
    body: {
      target: input.target,
      profile_id: input.profileId,
      reason: input.reason || null,
    },
  });

  if (error) {
    const body = await readFunctionsErrorBody(error);
    const message =
      (typeof body?.error === 'string' && body.error) ||
      error.message ||
      'Failed to delete account';
    return {
      ok: false,
      code: typeof body?.code === 'string' ? body.code : 'EDGE_NON_2XX',
      error: message,
      details: body ?? undefined,
    };
  }

  // `ok` is widened to boolean here so the failure branch below stays comparable;
  // the success shape is rebuilt explicitly at the return.
  const payload = data as
    | (Omit<AdminDeleteAccountSuccess, 'ok'> & {
        ok?: boolean;
        error?: string;
        code?: string;
      })
    | null;

  if (!payload || payload.ok === false || payload.error) {
    return {
      ok: false,
      code: typeof payload?.code === 'string' ? payload.code : 'DELETE_FAILED',
      error:
        (typeof payload?.error === 'string' && payload.error) ||
        'Failed to delete account',
      details: (payload as Record<string, unknown> | null) ?? undefined,
    };
  }

  return {
    ok: true,
    success: true,
    target: payload.target,
    profile_id: payload.profile_id,
    profile_mode: payload.profile_mode,
    auth_user_deleted: !!payload.auth_user_deleted,
    sessions_revoked: payload.sessions_revoked,
    deletion_requests_resolved: payload.deletion_requests_resolved,
    idempotent: payload.idempotent,
    message: payload.message,
    remaining_profiles: payload.remaining_profiles,
  };
}
