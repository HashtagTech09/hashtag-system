// Browser client for the parent-portal edge function (Phase 0, gap 1). /register no longer
// queries family tables with the anon key; every read and write for a student goes through
// here with the parent session token (or the staff login on /portal/register).
import { supabase } from "@/integrations/supabase/client";
import { withParentToken } from "@/lib/parentSession";

export async function callParentPortal<T = any>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.functions.invoke("parent-portal", {
    body: withParentToken({ action, ...params }),
  });
  if (error) {
    let message = error.message;
    try {
      const ctx = (error as any).context;
      if (ctx && typeof ctx.json === "function") message = (await ctx.json())?.error || message;
    } catch { /* keep the generic message */ }
    throw new Error(message);
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

export type StudentData = {
  enrollments: any[];
  promotions: Array<{ id: number; student_id: number; style_base: string | null; to_level: string | null; target_batch_id: number | null; status: string }>;
  active_cart: { batch_ids: number[]; cart_type: string } | null;
  drop_ins: any[];
  enrollment_cycles: Array<{ batch_id: number; cycle_id: number }>;
};

export const fetchStudentData = (studentId: number, batchIds?: number[]) =>
  callParentPortal<StudentData>("student-data", { student_id: studentId, ...(batchIds ? { batch_ids: batchIds } : {}) });

export const saveCart = (studentId: number, batchIds: number[], cartType: "add" | "renew") =>
  callParentPortal("cart", { student_id: studentId, op: "save", batch_ids: batchIds, cart_type: cartType });

export const markCartConverted = (studentId: number) =>
  callParentPortal("cart", { student_id: studentId, op: "convert" });

export const signupFamily = (input: { owner_name: string; student_name?: string; account_owner_type: string; phone?: string }) =>
  callParentPortal<{ existing: boolean; user: any; students: any[] }>("signup", input);

export const addStudentToAccount = (input: { name: string; user_id?: number; copy_contact?: boolean; phone?: string }) =>
  callParentPortal<{ student: any }>("add-student", input);

export const fetchBatchStats = (batchIds: number[]) =>
  callParentPortal<{ instructors: Record<number, string>; enroll_counts: Record<number, number> }>("batch-stats", { batch_ids: batchIds });
