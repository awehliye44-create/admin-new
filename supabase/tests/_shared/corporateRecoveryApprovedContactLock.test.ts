import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolveApprovedCorporateContact } from "../../functions/request-password-recovery/lib/corporatePasswordRecoveryProvision.ts";

type Row = Record<string, unknown>;

/** Minimal query double: applies ilike/eq/in filters over in-memory rows. */
function fakeAdmin(tables: Record<string, Row[]>) {
  const touched: string[] = [];
  return {
    touched,
    from(table: string) {
      touched.push(table);
      let rows = [...(tables[table] ?? [])];
      const q = {
        select: () => q,
        ilike: (col: string, v: string) => {
          const plain = v.replace(/\\(.)/g, "$1").toLowerCase();
          rows = rows.filter((r) => String(r[col] ?? "").toLowerCase() === plain);
          return q;
        },
        eq: (col: string, v: unknown) => {
          rows = rows.filter((r) => r[col] === v);
          return q;
        },
        in: (col: string, v: unknown[]) => {
          rows = rows.filter((r) => v.includes(r[col]));
          return q;
        },
        limit: () => q,
        then: (resolve: (v: { data: Row[]; error: null }) => unknown) =>
          resolve({ data: rows, error: null }),
      };
      return q;
    },
  };
}

const tables = {
  corporate_accounts: [
    { id: "acc-active", contact_email: "boss@active.co", status: "active" },
    { id: "acc-suspended", contact_email: "boss@suspended.co", status: "suspended" },
  ],
  corporate_users: [
    { email: "member@active.co", corporate_account_id: "acc-active", status: "active" },
    { email: "member@suspended.co", corporate_account_id: "acc-suspended", status: "active" },
    { email: "left@active.co", corporate_account_id: "acc-active", status: "inactive" },
  ],
  corporate_account_requests: [{ contact_email: "pending@request.co", status: "pending" }],
};

Deno.test("only the contact of an active account earns administrator provisioning", async () => {
  assertEquals(await resolveApprovedCorporateContact(fakeAdmin(tables), "Boss@Active.co"), {
    approved: true,
    contactAccountId: "acc-active",
  });
  assertEquals(await resolveApprovedCorporateContact(fakeAdmin(tables), "boss@suspended.co"), {
    approved: false,
    contactAccountId: null,
  });
});

Deno.test("active members of an active account get sign-in but never administrator access", async () => {
  assertEquals(await resolveApprovedCorporateContact(fakeAdmin(tables), "member@active.co"), {
    approved: true,
    contactAccountId: null,
  });
  for (const email of ["member@suspended.co", "left@active.co"]) {
    assertEquals((await resolveApprovedCorporateContact(fakeAdmin(tables), email)).approved, false);
  }
});

Deno.test("an unapproved account request never qualifies and is never consulted", async () => {
  const admin = fakeAdmin(tables);
  assertEquals((await resolveApprovedCorporateContact(admin, "pending@request.co")).approved, false);
  assertEquals(admin.touched.includes("corporate_account_requests"), false);
});
