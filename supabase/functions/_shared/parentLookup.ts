// Server copy of the phone -> account lookup that PhoneEntry.tsx used to run in the browser
// with the anon key. Runs only after a verified OTP, for that phone only.

import { normalizePhone10 } from "./otp.ts";

const phoneMatches = (value: string | null | undefined, phone10: string) => normalizePhone10(value) === phone10;

export type LookupResult =
  | { kind: "user"; user: any; students: any[] }
  | { kind: "new" }
  | { kind: "unlinked" };

async function findUsersByPhone(supabase: any, orgId: number, phone10: string) {
  const { data: exact, error } = await supabase.from("users").select("*").eq("organization_id", orgId).ilike("phone", `%${phone10}`);
  if (error) throw error;
  const exactMatches = (exact || []).filter((u: any) => phoneMatches(u.phone, phone10));
  if (exactMatches.length > 0) return exactMatches;
  const { data: candidates, error: err2 } = await supabase
    .from("users").select("*").eq("organization_id", orgId).ilike("phone", `%${phone10.slice(-4)}`).limit(50);
  if (err2) throw err2;
  return (candidates || []).filter((u: any) => phoneMatches(u.phone, phone10));
}

async function findStudentsByPhone(supabase: any, orgId: number, phone10: string) {
  const { data: exact, error } = await supabase
    .from("students").select("*, users(*)").eq("organization_id", orgId).ilike("phone", `%${phone10}`);
  if (error) throw error;
  const exactMatches = (exact || []).filter((s: any) => phoneMatches(s.phone, phone10));
  if (exactMatches.length > 0) return exactMatches;
  const { data: candidates, error: err2 } = await supabase
    .from("students").select("*, users(*)").eq("organization_id", orgId).ilike("phone", `%${phone10.slice(-4)}`).limit(50);
  if (err2) throw err2;
  return (candidates || []).filter((s: any) => phoneMatches(s.phone, phone10));
}

/** Strip staff-only columns before anything goes to the browser. */
export function publicUser(user: any) {
  if (!user) return user;
  const { auth_id: _a, scope_restricted: _s, ...rest } = user;
  return rest;
}
export function publicStudent(student: any) {
  if (!student) return student;
  return { ...student, users: student.users ? publicUser(student.users) : student.users };
}

export async function lookupAccountByPhone(supabase: any, orgId: number, rawPhone: string): Promise<LookupResult> {
  const phone10 = normalizePhone10(rawPhone);
  const users = await findUsersByPhone(supabase, orgId, phone10);
  if (users.length > 0) {
    const user = users[0];
    const { data: students, error } = await supabase
      .from("students").select("*, users(*)").eq("user_id", user.id).order("created_at", { ascending: true });
    if (error) throw error;
    if (students && students.length > 0) return { kind: "user", user: publicUser(user), students: students.map(publicStudent) };
    const orphans = (await findStudentsByPhone(supabase, orgId, phone10))
      .filter((s: any) => !s.user_id)
      .sort((a: any, b: any) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
    return { kind: "user", user: publicUser(user), students: orphans.map(publicStudent) };
  }

  const byPhone = await findStudentsByPhone(supabase, orgId, phone10);
  if (byPhone.length > 0) {
    const owner = byPhone[0].users;
    const ownerId = byPhone[0].user_id;
    if (!owner || !ownerId) return { kind: "unlinked" };
    const { data: siblings } = await supabase
      .from("students").select("*, users(*)").eq("user_id", ownerId).order("created_at", { ascending: true });
    return { kind: "user", user: publicUser(owner), students: (siblings || byPhone).map(publicStudent) };
  }
  return { kind: "new" };
}
