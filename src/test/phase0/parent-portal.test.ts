// Phase 0 gap 1, last part: /register reads and writes family data only through the
// parent-portal function, and anon loses its remaining policies on family tables.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { handlePortal } from "../../../supabase/functions/_shared/parentPortal.ts";
import { getParentSessionSecret, signParentSession } from "../../../supabase/functions/_shared/parentSession.ts";
import { FakeSupabase, fakeJwt, fakeRequest } from "./fakeSupabase";
import { allows, loadPolicies, MIGRATIONS_DIR, openPolicies } from "./policySim";

const env = (n: string) => ({ SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests" } as Record<string, string>)[n];
const PARENT_PHONE = "9876543210";
const OTHER_PHONE = "9000000001";
const NEW_PHONE = "9111111111";
const REGISTER_MIGRATION = "20261214090000_phase0_close_register_anon_access.sql";

function seed() {
  const owner = { id: 10, organization_id: 1, name: "Asha", phone: `+91${PARENT_PHONE}`, email: "asha@example.test", auth_id: null, scope_restricted: false };
  const other = { id: 11, organization_id: 1, name: "Other", phone: OTHER_PHONE, auth_id: null };
  const db = new FakeSupabase({
    system_settings: [{ id: 1, key: "default_organization_id", value: "1" }],
    users: [
      owner, other,
      { id: 50, organization_id: 1, name: "Front Desk", phone: "9000000050", auth_id: "auth-frontdesk" },
      { id: 60, organization_id: 1, name: "Teacher T", phone: "9000000060", auth_id: "auth-teacher" },
    ],
    user_roles: [{ id: 1, user_id: 50, roles: { name: "frontdesk" } }],
    students: [
      { id: 1, organization_id: 1, name: "Kid A", phone: null, user_id: 10, users: owner, created_at: "2026-01-01" },
      { id: 2, organization_id: 1, name: "Kid B", phone: OTHER_PHONE, user_id: 11, users: other, created_at: "2026-01-02" },
    ],
    enrollments: [
      { id: 1, organization_id: 1, student_id: 1, batch_id: 100, end_date: "2099-01-31" },
      { id: 2, organization_id: 1, student_id: 2, batch_id: 100, end_date: "2099-01-31" },
      { id: 3, organization_id: 1, student_id: 2, batch_id: 101, end_date: "2020-01-31" },
    ],
    student_promotions: [
      { id: 1, student_id: 1, status: "approved", style_base: "Jazz", to_level: "Level 2", target_batch_id: null },
      { id: 2, student_id: 2, status: "approved", style_base: "Ballet", to_level: "Level 2", target_batch_id: null },
      { id: 3, student_id: 1, status: "rejected", style_base: "Heels", to_level: "Level 2", target_batch_id: null },
    ],
    abandoned_carts: [
      { id: 1, student_id: 1, organization_id: 1, batch_ids: [100], cart_type: "add", status: "active", created_at: "2026-12-01" },
      { id: 2, student_id: 2, organization_id: 1, batch_ids: [101], cart_type: "add", status: "active", created_at: "2026-12-01" },
    ],
    drop_ins: [
      { id: 1, organization_id: 1, student_id: 1, is_adjusted: false, created_at: "2026-12-01" },
      { id: 2, organization_id: 1, student_id: 2, is_adjusted: false, created_at: "2026-12-01" },
    ],
    enrollment_cycles: [
      { id: 1, student_id: 1, batch_id: 100, cycle_id: 7 },
      { id: 2, student_id: 1, batch_id: 101, cycle_id: 8 },
      { id: 3, student_id: 2, batch_id: 100, cycle_id: 7 },
    ],
    batches: [
      { id: 100, instructor_id: 60 },
      { id: 101, instructor_id: null },
    ],
  });
  for (const id of ["auth-frontdesk", "auth-signup"]) db.authUsers[fakeJwt(id)] = { id };
  return db;
}

const token = async (phone: string) => signParentSession(phone, await getParentSessionSecret(env));
const call = (db: FakeSupabase, body: Record<string, unknown>, req = fakeRequest()) => handlePortal(db, req, body, env);

describe("parent portal: reading a student's data", () => {
  it("a parent gets only their own student's rows", async () => {
    const res = await call(seed(), { action: "student-data", student_id: 1, parent_token: await token(PARENT_PHONE) });
    expect(res.status).toBe(200);
    const body = res.body as any;
    expect(body.enrollments.map((e: any) => e.id)).toEqual([1]);
    expect(body.promotions.map((p: any) => p.id)).toEqual([1]);
    expect(body.active_cart.batch_ids).toEqual([100]);
    expect(body.drop_ins.map((d: any) => d.id)).toEqual([1]);
    expect(body.enrollment_cycles).toHaveLength(2);
  });

  it("batch_ids narrows the enrollment cycles", async () => {
    const res = await call(seed(), { action: "student-data", student_id: 1, batch_ids: [100], parent_token: await token(PARENT_PHONE) });
    expect((res.body as any).enrollment_cycles.map((c: any) => c.cycle_id)).toEqual([7]);
  });

  it("a parent cannot read a student on another phone", async () => {
    const res = await call(seed(), { action: "student-data", student_id: 2, parent_token: await token(PARENT_PHONE) });
    expect(res.status).toBe(403);
    expect(res.body).not.toHaveProperty("enrollments");
  });

  it("no token and no staff login is refused", async () => {
    expect((await call(seed(), { action: "student-data", student_id: 1 })).status).toBe(401);
    expect((await call(seed(), { action: "student-data", student_id: 1, parent_token: "garbage.token" })).status).toBe(401);
    expect((await call(seed(), { action: "cart", op: "save", student_id: 1, batch_ids: [100] })).status).toBe(401);
  });

  it("a signed-up login with no staff role is refused; front desk is allowed", async () => {
    const db = seed();
    expect((await call(db, { action: "student-data", student_id: 1 }, fakeRequest(fakeJwt("auth-signup")))).status).toBe(401);
    expect((await call(db, { action: "student-data", student_id: 2 }, fakeRequest(fakeJwt("auth-frontdesk")))).status).toBe(200);
  });
});

describe("parent portal: abandoned carts", () => {
  it("save expires the old cart and stores the new one for that student only", async () => {
    const db = seed();
    const res = await call(db, { action: "cart", op: "save", student_id: 1, batch_ids: [101, "x", -4, 101], cart_type: "renew", parent_token: await token(PARENT_PHONE) });
    expect(res.status).toBe(200);
    const mine = db.rows("abandoned_carts").filter((c) => c.student_id === 1);
    expect(mine.map((c) => c.status).sort()).toEqual(["active", "expired"]);
    expect(mine.find((c) => c.status === "active")).toMatchObject({ batch_ids: [101], cart_type: "renew", organization_id: 1 });
    expect(db.rows("abandoned_carts").find((c) => c.student_id === 2)?.status).toBe("active");
  });

  it("convert touches only the caller's student, and another phone is refused", async () => {
    const db = seed();
    expect((await call(db, { action: "cart", op: "convert", student_id: 2, parent_token: await token(PARENT_PHONE) })).status).toBe(403);
    expect((await call(db, { action: "cart", op: "convert", student_id: 1, parent_token: await token(PARENT_PHONE) })).status).toBe(200);
    expect(db.rows("abandoned_carts").map((c) => c.status)).toEqual(["converted", "active"]);
  });

  it("an unknown op is refused", async () => {
    expect((await call(seed(), { action: "cart", op: "delete", student_id: 1, parent_token: await token(PARENT_PHONE) })).status).toBe(400);
  });
});

describe("parent portal: signup and add student", () => {
  it("signup needs a verified phone and creates the account on that phone, not the one in the body", async () => {
    const db = seed();
    expect((await call(db, { action: "signup", owner_name: "X", phone: NEW_PHONE })).status).toBe(401);
    const res = await call(db, { action: "signup", owner_name: " Meera ", student_name: "Tara", account_owner_type: "parent_guardian", phone: OTHER_PHONE, parent_token: await token(NEW_PHONE) });
    expect(res.status).toBe(200);
    const body = res.body as any;
    expect(body.existing).toBe(false);
    expect(body.user).toMatchObject({ name: "Meera", phone: NEW_PHONE, account_owner_type: "parent_guardian", account_setup_completed: true });
    expect(body.user).not.toHaveProperty("auth_id");
    expect(body.students[0]).toMatchObject({ name: "Tara", user_id: body.user.id });
  });

  it("signup on a phone that already has an account returns that account and creates nothing", async () => {
    const db = seed();
    const usersBefore = db.rows("users").length;
    const res = await call(db, { action: "signup", owner_name: "Dup", parent_token: await token(PARENT_PHONE) });
    expect(res.body).toMatchObject({ existing: true });
    expect((res.body as any).students.map((s: any) => s.id)).toEqual([1]);
    expect(db.rows("users")).toHaveLength(usersBefore);
  });

  it("signup cannot set staff-only fields", async () => {
    const db = seed();
    await call(db, { action: "signup", owner_name: "Eve", auth_id: "auth-frontdesk", scope_restricted: true, organization_id: 99, parent_token: await token(NEW_PHONE) });
    const created = db.rows("users").find((u) => u.name === "Eve")!;
    expect(created.auth_id).toBeUndefined();
    expect(created.scope_restricted).toBeUndefined();
    expect(created.organization_id).toBe(1);
  });

  it("add-student goes under the verified phone's account only", async () => {
    const db = seed();
    const t = await token(PARENT_PHONE);
    expect((await call(db, { action: "add-student", name: "Sneaky", user_id: 11, parent_token: t })).status).toBe(403);
    const res = await call(db, { action: "add-student", name: "Kid C", user_id: 10, copy_contact: true, parent_token: t });
    expect(res.status).toBe(200);
    expect((res.body as any).student).toMatchObject({ name: "Kid C", user_id: 10, phone: `+91${PARENT_PHONE}` });
    expect((await call(db, { action: "add-student", name: "Nobody", parent_token: await token(NEW_PHONE) })).status).toBe(404);
    expect((await call(db, { action: "add-student", name: "Kid D" })).status).toBe(401);
  });

  it("front desk can sign a family up on the phone they typed", async () => {
    const db = seed();
    const res = await call(db, { action: "signup", owner_name: "Walk In", phone: NEW_PHONE }, fakeRequest(fakeJwt("auth-frontdesk")));
    expect(res.body).toMatchObject({ existing: false });
    expect((res.body as any).user.phone).toBe(NEW_PHONE);
  });
});

describe("parent portal: public batch stats", () => {
  it("returns instructor names and live head counts, and no student data", async () => {
    const res = await call(seed(), { action: "batch-stats", batch_ids: [100, 101] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ instructors: { 60: "Teacher T" }, enroll_counts: { 100: 2 } });
  });

  it("an unknown action is refused", async () => {
    expect((await call(seed(), { action: "list-users" })).status).toBe(400);
  });
});

describe("gap 1: anon after the register migration", () => {
  const after = loadPolicies();
  const sql = readFileSync(path.join(MIGRATIONS_DIR, REGISTER_MIGRATION), "utf8");

  it("anon keeps catalogue reads only", () => {
    const remaining = openPolicies(after, "anon").map((p) => `${p.table.replace("public.", "")}:${p.cmd}`).sort();
    expect(remaining).toEqual([
      "batch_sessions:select", "batches:select", "plan_cycles:select", "pricing_plans:select", "studios:select",
      "subscription_plan_cycles:select", "subscription_plans:select", "system_settings:select",
    ]);
  });

  it("anon cannot read or write any family table", () => {
    for (const table of ["users", "students", "enrollments", "drop_ins", "enrollment_cycles", "student_promotions", "abandoned_carts"]) {
      for (const cmd of ["select", "insert", "update", "delete"]) {
        expect(allows(after, "anon", table, cmd), `${table} ${cmd}`).toEqual([]);
      }
    }
  });

  it("has an UNDO line for each dropped policy and fails closed", () => {
    const forward = (sql.match(/^drop policy if exists "[^"]+"/gm) || []).map((l) => l.match(/"([^"]+)"/)![1]);
    const undo = (sql.match(/^--   create policy "[^"]+"/gm) || []).map((l) => l.match(/"([^"]+)"/)![1]);
    expect(forward).toHaveLength(11);
    expect(new Set(undo)).toEqual(new Set(forward));
    expect(sql).toMatch(/raise exception 'Phase 0: anon policies still open on family tables/);
    expect(sql).toMatch(/\nbegin;/);
    expect(sql).toMatch(/\ncommit;/);
  });
});

describe("gap 1: /register code no longer queries family tables from the browser", () => {
  const dir = path.resolve(__dirname, "../../components/register");
  const FAMILY = ["users", "students", "enrollments", "drop_ins", "enrollment_cycles", "student_promotions", "abandoned_carts", "payments"];

  it("no register component calls supabase.from() on a family table", () => {
    const hits: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx"))) {
      const src = readFileSync(path.join(dir, file), "utf8");
      for (const m of src.matchAll(/\.from\(\s*["'`](\w+)["'`]\s*\)/g)) {
        if (FAMILY.includes(m[1])) hits.push(`${file}: ${m[1]}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
