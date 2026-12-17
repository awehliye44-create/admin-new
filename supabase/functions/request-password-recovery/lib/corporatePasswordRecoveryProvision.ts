/**
 * Corporate password-recovery helpers — resolve known corporate contacts and
 * provision Auth users when contact email has no auth.users row.
 * Pure enough for Deno edge; uses Supabase client types loosely.
 */

export type CorporateAuthEnsureResult =
  | { ok: true; created: boolean; userId: string }
  | { ok: false; reason: "not_corporate_contact" | "create_failed" };

/**
 * Sign-in may be created only for a contact an administrator has already approved:
 * the registered contact of an active company account, or an active member of one.
 * Pending, rejected or suspended requests never qualify.
 */
export async function resolveApprovedCorporateContact(
  // deno-lint-ignore no-explicit-any
  admin: any,
  email: string,
): Promise<{ approved: boolean; contactAccountId: string | null }> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return { approved: false, contactAccountId: null };
  // ilike treats % and _ as wildcards; an address containing them must never match another contact.
  const exact = normalized.replace(/[\\%_]/g, (c) => `\\${c}`);

  const { data: accounts, error: accountError } = await admin
    .from("corporate_accounts")
    .select("id")
    .ilike("contact_email", exact)
    .eq("status", "active")
    .limit(1);
  if (accountError) {
    console.warn("[password-recovery] corporate account lookup failed", {
      message: accountError.message,
    });
    return { approved: false, contactAccountId: null };
  }
  const contactAccountId = (accounts?.[0]?.id as string | undefined) ?? null;
  if (contactAccountId) return { approved: true, contactAccountId };

  const { data: members, error: memberError } = await admin
    .from("corporate_users")
    .select("corporate_account_id")
    .ilike("email", exact)
    .eq("status", "active");
  if (memberError) {
    console.warn("[password-recovery] corporate member lookup failed", {
      message: memberError.message,
    });
    return { approved: false, contactAccountId: null };
  }
  const memberAccountIds = (members ?? [])
    .map((m: { corporate_account_id?: string | null }) => m.corporate_account_id)
    .filter(Boolean);
  if (memberAccountIds.length === 0) return { approved: false, contactAccountId: null };

  const { data: activeAccounts, error: activeError } = await admin
    .from("corporate_accounts")
    .select("id")
    .in("id", memberAccountIds)
    .eq("status", "active")
    .limit(1);
  if (activeError) {
    console.warn("[password-recovery] corporate member account lookup failed", {
      message: activeError.message,
    });
    return { approved: false, contactAccountId: null };
  }
  return { approved: (activeAccounts ?? []).length > 0, contactAccountId: null };
}

/**
 * If email is an approved corporate contact but has no Auth user, create one
 * (email confirmed) and best-effort link corporate_users / corporate_user_accounts.
 */
export async function ensureCorporateAuthUserForRecovery(
  // deno-lint-ignore no-explicit-any
  admin: any,
  email: string,
): Promise<CorporateAuthEnsureResult> {
  const normalized = email.trim().toLowerCase();
  const contact = await resolveApprovedCorporateContact(admin, normalized);
  if (!contact.approved) return { ok: false, reason: "not_corporate_contact" };

  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email: normalized,
    email_confirm: true,
    user_metadata: {
      account_type: "corporate",
      source: "corporate_password_recovery",
    },
  });

  let userId: string | null = created?.user?.id ?? created?.id ?? null;
  let createdFlag = Boolean(userId);

  if (createError || !userId) {
    const msg = String(createError?.message ?? "").toLowerCase();
    const already =
      msg.includes("already") ||
      msg.includes("registered") ||
      msg.includes("exists");
    if (!already) {
      console.error("[password-recovery] corporate createUser failed", {
        message: createError?.message,
      });
      return { ok: false, reason: "create_failed" };
    }
    // Fetch existing by listing is expensive; generateLink after this path handles existing.
    // Try getUserByEmail via admin API if available.
    try {
      const { data: listed } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
      const users = listed?.users ?? [];
      const hit = users.find((u: { email?: string }) => (u.email || "").toLowerCase() === normalized);
      userId = hit?.id ?? null;
      createdFlag = false;
    } catch (e) {
      console.warn("[password-recovery] corporate listUsers after exists failed", {
        message: e instanceof Error ? e.message : "unknown",
      });
    }
    if (!userId) {
      // User exists for generateLink even if we cannot resolve id for linking.
      return { ok: true, created: false, userId: "" };
    }
  }

  // Best-effort link corporate_users
  try {
    await admin
      .from("corporate_users")
      .update({ user_id: userId })
      .ilike("email", normalized.replace(/[\\%_]/g, (c) => `\\${c}`))
      .eq("status", "active")
      .is("user_id", null);
  } catch (e) {
    console.warn("[password-recovery] corporate_users link failed", {
      message: e instanceof Error ? e.message : "unknown",
    });
  }

  try {
    // Administrator access goes only to the registered contact of an approved, active account.
    const accountId = contact.contactAccountId;
    if (accountId && userId) {
      const { data: existing } = await admin
        .from("corporate_user_accounts")
        .select("id, user_id")
        .eq("corporate_account_id", accountId)
        .limit(1);
      if (!existing?.length) {
        await admin.from("corporate_user_accounts").insert({
          corporate_account_id: accountId,
          user_id: userId,
          role: "admin",
        });
      } else if (!existing[0].user_id) {
        await admin
          .from("corporate_user_accounts")
          .update({ user_id: userId })
          .eq("id", existing[0].id);
      }
    }
  } catch (e) {
    console.warn("[password-recovery] corporate_user_accounts link failed", {
      message: e instanceof Error ? e.message : "unknown",
    });
  }

  return { ok: true, created: createdFlag, userId: userId || "" };
}
