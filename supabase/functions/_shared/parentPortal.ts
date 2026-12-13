// Phase 0, gap 1 (last part): the parent portal.
// /register used to read and write users, students, enrollments, drop-ins, enrollment cycles,
// promotions and abandoned carts straight from the browser with the public anon key, so anyone
// could list every family. Those calls now come here. The function runs with the service role
// and answers only for:
//   * a parent holding a parent session token (issued after a correct WhatsApp OTP), and only
//     for students on that phone, or
//   * signed-in staff (the same component tree is used by /portal/register).
// "batch-stats" is the one public action: per-batch instructor names and live head counts,
// with no student data.

import { authorizeStudentAccess, getParentSession, getStaffCaller } from "./access.ts";
import { lookupAccountByPhone, publicStudent, publicUser } from "./parentLookup.ts";
import { normalizePhone10 } from "./otp.ts";

type Env = (name: string) => string | undefined;
export type PortalResult = { status: number; body: Record<string, unknown> };

const ok = (body: Record<string, unknown>): PortalResult => ({ status: 200, body });
const fail = (status: number, error: string): PortalResult => ({ status, body: { error } });

const MAX_IDS = 100;
const OWNER_TYPES = ["self", "parent_guardian"];

function idList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_IDS);
}

function cleanName(value: unknown): string {
  return String(value ?? "").trim().slice(0, 120);
}

export async function loadOrgId(supabase: any): Promise<number> {
  const { data } = await supabase
    .from("system_settings").select("value").eq("key", "default_organization_id").limit(1).maybeSingle();
  return Number(data?.value ?? 1) || 1;
}

function todayIST(now = new Date()): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

/** Who is asking for account-level actions (signup, add student). */
async function accountCaller(supabase: any, req: Request, body: any, env: Env) {
  const session = await getParentSession(body?.parent_token, env);
  if (session) return { via: "parent" as const, phone: normalizePhone10(session.phone) };
  const staff = await getStaffCaller(supabase, req);
  if (staff) {
    const phone = normalizePhone10(body?.phone);
    return phone.length === 10 ? { via: "staff" as const, phone } : null;
  }
  return null;
}

// ── student-data ─────────────────────────────────────────────────────
// Everything StudentDashboard and JoinBatchFlow read for one student.
async function studentData(supabase: any, studentId: number, orgId: number, batchIds: number[]) {
  const enrollmentsQ = supabase
    .from("enrollments")
    .select("*, batches(name, batch_code, studio_id, style_base), subscription_plans(name), start_cycle:plan_cycles!enrollments_start_cycle_id_fkey(name), end_cycle:plan_cycles!enrollments_end_cycle_id_fkey(name)")
    .eq("student_id", studentId)
    .eq("organization_id", orgId)
    .order("end_date", { ascending: false });
  const promotionsQ = supabase
    .from("student_promotions")
    .select("id, student_id, style_base, to_level, target_batch_id, status")
    .eq("student_id", studentId)
    .in("status", ["approved", "pending"]);
  const cartQ = supabase
    .from("abandoned_carts")
    .select("id, student_id, batch_ids, cart_type, status, created_at")
    .eq("student_id", studentId)
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1);
  const dropInsQ = supabase
    .from("drop_ins")
    .select("*, payment:payments!drop_ins_payment_id_fkey(final_amount, gst), batch_sessions(session_date, style, start_time, end_time, batches(id, name, batch_code, style, style_base))")
    .eq("student_id", studentId)
    .eq("is_adjusted", false)
    .eq("organization_id", orgId)
    .order("created_at", { ascending: false });
  let cyclesQ = supabase.from("enrollment_cycles").select("batch_id, cycle_id").eq("student_id", studentId);
  if (batchIds.length > 0) cyclesQ = cyclesQ.in("batch_id", batchIds);

  const [enr, promo, cart, drops, cycles] = await Promise.all([enrollmentsQ, promotionsQ, cartQ, dropInsQ, cyclesQ]);
  const firstError = [enr, promo, cart, drops, cycles].find((r: any) => r.error)?.error;
  if (firstError) throw new Error(firstError.message);
  return {
    enrollments: enr.data || [],
    promotions: promo.data || [],
    active_cart: (cart.data || [])[0] ?? null,
    drop_ins: drops.data || [],
    enrollment_cycles: cycles.data || [],
  };
}

// ── cart ─────────────────────────────────────────────────────────────
async function cartAction(supabase: any, studentId: number, orgId: number, body: any): Promise<PortalResult> {
  const op = String(body?.op || "");
  if (op === "save") {
    const batchIds = idList(body?.batch_ids);
    if (batchIds.length === 0) return ok({ success: true, saved: false });
    const cartType = body?.cart_type === "renew" ? "renew" : "add";
    await supabase.from("abandoned_carts").update({ status: "expired" }).eq("student_id", studentId).eq("status", "active");
    const { error } = await supabase.from("abandoned_carts").insert({
      student_id: studentId, organization_id: orgId, batch_ids: batchIds, cart_type: cartType, status: "active",
    });
    if (error) return fail(500, error.message);
    return ok({ success: true, saved: true });
  }
  if (op === "convert" || op === "expire") {
    const { error } = await supabase
      .from("abandoned_carts").update({ status: op === "convert" ? "converted" : "expired" })
      .eq("student_id", studentId).eq("status", "active");
    if (error) return fail(500, error.message);
    return ok({ success: true });
  }
  return fail(400, "op must be save, convert or expire");
}

// ── signup ───────────────────────────────────────────────────────────
// New family: one users row for the verified phone and the first student under it.
async function signup(supabase: any, phone: string, orgId: number, body: any): Promise<PortalResult> {
  const ownerName = cleanName(body?.owner_name);
  const ownerType = OWNER_TYPES.includes(body?.account_owner_type) ? body.account_owner_type : "self";
  const studentName = ownerType === "self" ? ownerName : cleanName(body?.student_name);
  if (!ownerName) return fail(400, "Enter the account owner's name");
  if (!studentName) return fail(400, "Enter the student's name");

  const existing = await lookupAccountByPhone(supabase, orgId, phone);
  if (existing.kind === "user") return ok({ existing: true, user: existing.user, students: existing.students });
  if (existing.kind === "unlinked") return fail(409, "This number is already on a student record. Please ask the front desk to link it.");

  const now = new Date().toISOString();
  const { data: user, error: userErr } = await supabase.from("users").insert({
    organization_id: orgId,
    name: ownerName,
    phone,
    account_owner_type: ownerType,
    account_setup_completed: true,
    account_setup_completed_at: now,
  }).select().single();
  if (userErr) return fail(500, userErr.message);
  const { data: student, error: studErr } = await supabase
    .from("students").insert({ organization_id: orgId, name: studentName, user_id: user.id }).select("*, users(*)").single();
  if (studErr) return fail(500, studErr.message);
  return ok({ existing: false, user: publicUser(user), students: [publicStudent(student)] });
}

// ── add-student ──────────────────────────────────────────────────────
async function addStudent(supabase: any, phone: string, orgId: number, body: any): Promise<PortalResult> {
  const name = cleanName(body?.name);
  if (!name) return fail(400, "Enter the student's name");
  const account = await lookupAccountByPhone(supabase, orgId, phone);
  if (account.kind !== "user") return fail(404, "No account on this phone yet");
  const owner = account.user;
  if (body?.user_id != null && Number(body.user_id) !== Number(owner.id)) {
    return fail(403, "This account is not on the verified phone number");
  }
  const row: Record<string, unknown> = { organization_id: owner.organization_id || orgId, user_id: owner.id, name };
  if (body?.copy_contact) {
    row.phone = owner.phone ?? null;
    row.email = owner.email ?? null;
  }
  const { data: created, error } = await supabase.from("students").insert(row).select("*, users(*)").single();
  if (error) return fail(500, error.message);
  return ok({ student: publicStudent(created) });
}

// ── batch-stats (public) ─────────────────────────────────────────────
async function batchStats(supabase: any, body: any, now = new Date()): Promise<PortalResult> {
  const batchIds = idList(body?.batch_ids);
  if (batchIds.length === 0) return ok({ instructors: {}, enroll_counts: {} });
  const { data: batches, error } = await supabase.from("batches").select("id, instructor_id").in("id", batchIds);
  if (error) return fail(500, error.message);
  const instructorIds = [...new Set((batches || []).map((b: any) => b.instructor_id).filter(Boolean))];
  const instructors: Record<number, string> = {};
  if (instructorIds.length > 0) {
    const { data: users } = await supabase.from("users").select("id, name").in("id", instructorIds);
    (users || []).forEach((u: any) => { instructors[u.id] = u.name; });
  }
  const { data: live } = await supabase
    .from("enrollments").select("batch_id").in("batch_id", batchIds).gte("end_date", todayIST(now));
  const counts: Record<number, number> = {};
  (live || []).forEach((e: any) => { counts[e.batch_id] = (counts[e.batch_id] || 0) + 1; });
  return ok({ instructors, enroll_counts: counts });
}

export async function handlePortal(supabase: any, req: Request, body: any, env: Env): Promise<PortalResult> {
  const action = String(body?.action || "");
  const orgId = await loadOrgId(supabase);

  if (action === "batch-stats") return batchStats(supabase, body);

  if (action === "signup" || action === "add-student") {
    const caller = await accountCaller(supabase, req, body, env);
    if (!caller) return fail(401, "Verify your phone with the WhatsApp OTP first");
    return action === "signup" ? signup(supabase, caller.phone, orgId, body) : addStudent(supabase, caller.phone, orgId, body);
  }

  if (action === "student-data" || action === "cart") {
    const studentId = Number(body?.student_id);
    const access = await authorizeStudentAccess(supabase, req, body?.parent_token, studentId, env);
    if ("error" in access) return fail(access.status, access.error);
    if (action === "cart") return cartAction(supabase, studentId, orgId, body);
    return ok(await studentData(supabase, studentId, orgId, idList(body?.batch_ids)));
  }

  return fail(400, "Unknown action");
}

// Exposed for tests.
export const _internal = { idList, todayIST };
