// Phase 0 gap 1: the public key reads and writes studio tables; any signed-in user changes roles.
// Also covers the "signup + USING (true)" and "OTP read access" findings.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { authorizeStudentAccess, getStaffCaller } from "../../../supabase/functions/_shared/access.ts";
import { getParentSessionSecret, signParentSession } from "../../../supabase/functions/_shared/parentSession.ts";
import { FakeSupabase, fakeJwt, fakeRequest } from "./fakeSupabase";
import { allows, loadPolicies, MIGRATIONS_DIR, openPolicies } from "./policySim";

const env = (n: string) => ({ SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests" } as Record<string, string>)[n];
const PARENT_PHONE = "9876543210";
const OTHER_PHONE = "9000000001";

const ANON_MIGRATION = "20261210091000_phase0_close_unused_anon_access.sql";
const STAFF_MIGRATION = "20261210092000_phase0_staff_only_signed_in_access.sql";
const REGISTER_MIGRATION = "20261214090000_phase0_close_register_anon_access.sql";
const PHASE0_MIGRATIONS = ["20261210090000_phase0_otp_hash_and_payment_checks.sql", ANON_MIGRATION, STAFF_MIGRATION];

function seed() {
  const db = new FakeSupabase({
    students: [
      { id: 1, phone: null, user_id: 10, organization_id: 1, users: { id: 10, phone: `+91${PARENT_PHONE}` } },
      { id: 2, phone: OTHER_PHONE, user_id: 11, organization_id: 1, users: { id: 11, phone: OTHER_PHONE } },
    ],
    users: [
      { id: 50, auth_id: "auth-admin" },
      { id: 51, auth_id: "auth-parent-role" },
      { id: 52, auth_id: "auth-frontdesk" },
    ],
    user_roles: [
      { id: 1, user_id: 50, roles: { name: "admin" } },
      { id: 2, user_id: 51, roles: { name: "parent" } },
      { id: 3, user_id: 52, roles: { name: "frontdesk" } },
    ],
  });
  for (const id of ["auth-admin", "auth-parent-role", "auth-frontdesk", "auth-signup"]) {
    db.authUsers[fakeJwt(id)] = { id };
  }
  return db;
}

const parentToken = async (phone: string) => signParentSession(phone, await getParentSessionSecret(env));

describe("gap 1: who may act for a student (edge functions)", () => {
  it("a parent with an OTP session may act for a student on that phone", async () => {
    const res = await authorizeStudentAccess(seed(), fakeRequest(), await parentToken(PARENT_PHONE), 1, env);
    expect(res).toMatchObject({ ok: true, via: "parent" });
  });

  it("a parent may not act for a student on another phone", async () => {
    const res = await authorizeStudentAccess(seed(), fakeRequest(), await parentToken(PARENT_PHONE), 2, env);
    expect(res).toMatchObject({ ok: false, status: 403 });
  });

  it("no OTP session and no staff login is refused", async () => {
    expect(await authorizeStudentAccess(seed(), fakeRequest(), undefined, 1, env)).toMatchObject({ ok: false, status: 401 });
    expect(await authorizeStudentAccess(seed(), fakeRequest(), "garbage.token", 1, env)).toMatchObject({ ok: false, status: 401 });
  });

  it("the public anon key (a JWT with no user) is not staff", async () => {
    expect(await getStaffCaller(seed(), fakeRequest("anon.key.jwt"))).toBeNull();
  });

  it("a self-signup account (signed in, no users row) is not staff", async () => {
    expect(await getStaffCaller(seed(), fakeRequest(fakeJwt("auth-signup")))).toBeNull();
    expect(await authorizeStudentAccess(seed(), fakeRequest(fakeJwt("auth-signup")), undefined, 2, env)).toMatchObject({ ok: false, status: 401 });
  });

  it("a student-side role (parent) is not staff", async () => {
    expect(await getStaffCaller(seed(), fakeRequest(fakeJwt("auth-parent-role")))).toBeNull();
  });

  it("staff may act for any student, even with a parent token for another phone in the tab", async () => {
    expect(await getStaffCaller(seed(), fakeRequest(fakeJwt("auth-frontdesk")))).toEqual({ userId: 52, roles: ["frontdesk"] });
    const res = await authorizeStudentAccess(seed(), fakeRequest(fakeJwt("auth-admin")), await parentToken(PARENT_PHONE), 2, env);
    expect(res).toMatchObject({ ok: true, via: "staff" });
  });

  it("rejects a bad student id before any lookup", async () => {
    expect(await authorizeStudentAccess(seed(), fakeRequest(), undefined, Number("x"), env)).toMatchObject({ ok: false, status: 400 });
  });
});

describe("gap 1: database policies after the Phase 0 migrations (replayed from supabase/migrations)", () => {
  const before = loadPolicies({ exclude: PHASE0_MIGRATIONS });
  // State after the first three Phase 0 migrations; the fourth is covered in parent-portal.test.ts.
  const after = loadPolicies({ exclude: [REGISTER_MIGRATION] });

  it("the replay sees the problem on main: anon reads OTPs, signed-in users write user_roles", () => {
    expect(allows(before, "anon", "whatsapp_otp", "select")).not.toHaveLength(0);
    expect(allows(before, "anon", "payments", "insert")).not.toHaveLength(0);
    // 107 on main: 20261210091000 drops "Allow authenticated all whatsapp_otp", 20261210092000 restricts the other 106.
    expect(openPolicies(before, "authenticated").length).toBe(107);
    expect(openPolicies(before, "authenticated").some((p) => p.table === "public.user_roles" && p.cmd === "insert")).toBe(true);
  });

  it("nothing is open to every signed-in user any more", () => {
    expect(openPolicies(after, "authenticated")).toEqual([]);
  });

  it("role changes need an admin or unscoped manager; other studio writes need staff", () => {
    for (const cmd of ["insert", "update", "delete"]) {
      for (const p of allows(after, "authenticated", "user_roles", cmd)) {
        expect(p.using ?? p.check).toContain("public.can_manage_staff()");
        if (p.check) expect(p.check).toContain("public.can_manage_staff()");
      }
    }
    for (const p of allows(after, "authenticated", "system_settings", "update")) expect(p.check).toBe("public.can_manage_staff()");
    for (const p of allows(after, "authenticated", "payments", "update")) expect(p.using).toBe("public.is_org_staff()");
    const usersRead = allows(after, "authenticated", "users", "select");
    expect(usersRead.map((p) => p.using)).toEqual(["public.is_org_staff() or auth_id = auth.uid()"]);
  });

  it("anon can no longer touch OTPs, the notification log, pending enrollments or cash requests", () => {
    for (const table of ["whatsapp_otp", "notification_log", "pending_enrollments", "cash_payment_requests", "payment_allocations", "drop_in_credits"]) {
      for (const cmd of ["select", "insert", "update", "delete"]) {
        expect(allows(after, "anon", table, cmd), `${table} ${cmd}`).toEqual([]);
      }
    }
  });

  it("anon can no longer write payments, enrollments, enrollment cycles or drop-ins", () => {
    for (const [table, cmd] of [["payments", "insert"], ["enrollments", "insert"], ["enrollment_cycles", "insert"], ["drop_ins", "insert"], ["drop_ins", "update"]]) {
      expect(allows(after, "anon", table, cmd), `${table} ${cmd}`).toEqual([]);
    }
  });

  it("signed-in staff keep no OTP access (service role only)", () => {
    expect(allows(after, "authenticated", "whatsapp_otp", "select")).toEqual([]);
  });

  it("records what anon still has, so the next lane closes exactly this list", () => {
    const remaining = openPolicies(after, "anon").map((p) => `${p.table.replace("public.", "")}:${p.cmd}`).sort();
    expect(remaining).toEqual([
      "abandoned_carts:insert", "abandoned_carts:select", "abandoned_carts:update",
      "batch_sessions:select", "batches:select", "drop_ins:select", "enrollment_cycles:select", "enrollments:select",
      "plan_cycles:select", "pricing_plans:select", "student_promotions:select", "students:insert", "students:select",
      "studios:select", "subscription_plan_cycles:select", "subscription_plans:select", "system_settings:select",
      "users:insert", "users:select",
    ]);
  });
});

describe("gap 1: migration text", () => {
  const read = (f: string) => readFileSync(path.join(MIGRATIONS_DIR, f), "utf8");

  it("every Phase 0 migration carries an UNDO block and is not applied by accident (no apply markers)", () => {
    for (const f of PHASE0_MIGRATIONS) {
      const sql = read(f);
      expect(sql, f).toMatch(/-- UNDO/);
      expect(sql, f).toMatch(/\nbegin;/);
      expect(sql, f).toMatch(/\ncommit;/);
    }
  });

  it("the staff check counts only organization roles and the reviewed superadmin list", () => {
    const sql = read(STAFF_MIGRATION);
    const fn = sql.slice(sql.indexOf("create or replace function public.is_org_staff()"), sql.indexOf("create or replace function public.can_manage_staff()"));
    expect(fn).toContain("u.auth_id = auth.uid()");
    expect(fn).toContain("r.name in ('admin', 'manager', 'instructor', 'frontdesk')");
    expect(fn).not.toContain("'parent'");
    expect(fn).toContain("private.phase0_superadmins");
    expect(fn).toContain("security definer");
  });

  it("the staff migration fails closed if any open signed-in policy is left", () => {
    const sql = read(STAFF_MIGRATION);
    expect(sql).toMatch(/raise exception 'Phase 0: authenticated policies still open/);
  });

  it("the undo block restores every policy the staff migration changes", () => {
    const sql = read(STAFF_MIGRATION);
    const forward = sql.match(/^alter policy "[^"]+" on [\w.]+/gm) || [];
    const undo = (sql.match(/^--   alter policy "[^"]+" on [\w.]+/gm) || []).map((l) => l.replace(/^--   /, ""));
    expect(forward.length).toBe(106);
    expect(new Set(undo)).toEqual(new Set(forward));
  });

  it("only managers can link a login or lift a scope restriction on users", () => {
    const sql = read(STAFF_MIGRATION);
    expect(sql).toContain("create trigger guard_users_privileged_columns");
    expect(sql).toContain("new.auth_id is distinct from old.auth_id");
    expect(sql).toContain("not in ('authenticated', 'anon')");
  });
});
