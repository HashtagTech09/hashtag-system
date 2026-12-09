// Caller checks for edge functions that run with the service role key.
// A caller is either signed-in staff (JWT of a public.users row holding an org role) or a
// parent holding a parent session token for the phone that owns the student.

import { getParentSessionSecret, phoneOwns, verifyParentSession, type ParentSession } from "./parentSession.ts";

export const ORG_ROLES = ["admin", "manager", "instructor", "frontdesk"];

type Env = (name: string) => string | undefined;

export type StaffCaller = { userId: number; roles: string[] };

export async function getStaffCaller(supabase: any, req: Request): Promise<StaffCaller | null> {
  const header = req.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token || token.split(".").length !== 3) return null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user?.id) return null;
    const { data: staff } = await supabase.from("users").select("id").eq("auth_id", data.user.id).maybeSingle();
    if (!staff) return null;
    const { data: roleRows } = await supabase
      .from("user_roles")
      .select("roles!inner(name)")
      .eq("user_id", staff.id);
    const roles = (roleRows || []).map((r: any) => r.roles?.name).filter((n: string) => ORG_ROLES.includes(n));
    return roles.length > 0 ? { userId: staff.id, roles } : null;
  } catch {
    return null;
  }
}

export async function getParentSession(parentToken: unknown, env: Env): Promise<ParentSession | null> {
  if (!parentToken) return null;
  return verifyParentSession(parentToken, await getParentSessionSecret(env));
}

export async function loadStudentOwner(supabase: any, studentId: number) {
  const { data } = await supabase
    .from("students")
    .select("id, phone, user_id, organization_id, users(id, phone)")
    .eq("id", studentId)
    .maybeSingle();
  return data as { id: number; phone: string | null; user_id: number | null; organization_id: number; users: { id: number; phone: string | null } | null } | null;
}

export function sessionOwnsStudent(session: ParentSession, student: { phone?: string | null; users?: { phone?: string | null } | null } | null): boolean {
  if (!student) return false;
  return phoneOwns(session.phone, student.users?.phone, student.phone);
}

export type StudentAccess =
  | { ok: true; via: "staff"; staff: StaffCaller }
  | { ok: true; via: "parent"; session: ParentSession }
  | { ok: false; status: number; error: string };

/** Staff may act for any student; a parent only for students on the verified phone. */
export async function authorizeStudentAccess(
  supabase: any,
  req: Request,
  parentToken: unknown,
  studentId: number,
  env: Env,
): Promise<StudentAccess> {
  if (!Number.isFinite(studentId) || studentId <= 0) return { ok: false, status: 400, error: "Valid student_id required" };
  const session = await getParentSession(parentToken, env);
  if (session) {
    const student = await loadStudentOwner(supabase, studentId);
    if (sessionOwnsStudent(session, student)) return { ok: true, via: "parent", session };
  }
  // Staff may act for any student, even if the tab also holds a parent token for another phone.
  const staff = await getStaffCaller(supabase, req);
  if (staff) return { ok: true, via: "staff", staff };
  if (session) return { ok: false, status: 403, error: "This student is not on the verified phone number" };
  return { ok: false, status: 401, error: "Verify your phone with the WhatsApp OTP first" };
}
