// Loads the facts an order is priced on from the database (never from the browser) and
// returns the server price plus a cleaned copy of enrollment_data (Phase 0, gap 2).
// Used by create-razorpay-order and send-cash-confirmation (cash requests).

import { getDropInAdjustmentAmount, priceOrder, resolvePricingDate, type OrderKind, type PlanCycle } from "./fees.ts";

export type PricedOrder =
  | { ok: true; kind: OrderKind; total: number; subtotal: number; gst: number; enrollmentData: any; pricingDate: string }
  | { ok: false; status: number; error: string };

export function orderKindOf(enrollmentData: any): OrderKind {
  if (enrollmentData?.drop_in) return "drop_in";
  const rows: any[] = enrollmentData?.enrollments || [];
  if ((enrollmentData?.existing_extensions?.length ?? 0) > 0 || (rows.length > 0 && rows.every((r) => r?.status_type === "ADD"))) {
    return "add_batch";
  }
  return "registration";
}

async function loadDropInFees(supabase: any, orgId: number) {
  const { data } = await supabase
    .from("system_settings").select("key, value").eq("organization_id", orgId).in("key", ["drop_in_fee", "drop_in_long_fee"]);
  const out: { regularTotal?: number; longTotal?: number } = {};
  (data || []).forEach((row: any) => {
    const v = Number(row.value);
    if (!Number.isFinite(v) || v <= 0) return;
    if (row.key === "drop_in_fee") out.regularTotal = v;
    if (row.key === "drop_in_long_fee") out.longTotal = v;
  });
  return out;
}

export async function priceOrderFromDb(
  supabase: any,
  p: { studentId: number; orgId: number; batchIds: number[]; enrollmentData: any; clientDate?: string | null; testMode: boolean },
): Promise<PricedOrder> {
  const data = JSON.parse(JSON.stringify(p.enrollmentData || {}));
  const kind = orderKindOf(data);
  const pricingDate = resolvePricingDate(p.clientDate ?? data.business_date ?? data.date ?? null, p.testMode);

  // Drop-in adjustment: amount comes from the stored drop-in, and it must be this student's.
  let dropInAdjustmentAmount = 0;
  if (data.drop_in_adjustment?.drop_in_id) {
    const { data: dropIn } = await supabase
      .from("drop_ins")
      .select("id, amount, student_id, is_adjusted, payment:payments!drop_ins_payment_id_fkey(final_amount, gst)")
      .eq("id", data.drop_in_adjustment.drop_in_id)
      .maybeSingle();
    if (!dropIn || Number(dropIn.student_id) !== p.studentId || dropIn.is_adjusted) {
      return { ok: false, status: 400, error: "Drop-in adjustment is not available for this student" };
    }
    dropInAdjustmentAmount = getDropInAdjustmentAmount(dropIn);
    data.drop_in_adjustment = { drop_in_id: dropIn.id, adjusted_amount: dropInAdjustmentAmount };
  }

  if (kind === "drop_in") {
    const sessionId = Number(data.drop_in?.batch_session_id);
    const { data: session } = await supabase
      .from("batch_sessions").select("id, batch_id, start_time, end_time").eq("id", sessionId).maybeSingle();
    if (!session) return { ok: false, status: 400, error: "Drop-in session not found" };
    if (p.batchIds.length && !p.batchIds.includes(Number(session.batch_id))) {
      return { ok: false, status: 400, error: "Drop-in session does not belong to the selected batch" };
    }
    const priced = priceOrder({
      kind, today: pricingDate, planCycles: [], batches: [], studentEnrollments: [],
      dropInSession: session, dropInSettings: await loadDropInFees(supabase, p.orgId),
    });
    if (priced.ok === false) return { ok: false, status: 400, error: priced.error };
    data.drop_in = { ...data.drop_in, student_id: p.studentId, organization_id: p.orgId, amount: priced.subtotal };
    return { ok: true, kind, total: priced.total, subtotal: priced.subtotal, gst: priced.gst, enrollmentData: data, pricingDate };
  }

  const rows: any[] = data.enrollments || [];
  if (rows.length === 0) return { ok: false, status: 400, error: "No enrollments in this order" };
  const planIds = Array.from(new Set(rows.map((r) => Number(r.subscription_plan_id))));
  if (planIds.length !== 1 || !Number.isFinite(planIds[0])) return { ok: false, status: 400, error: "One plan per order" };
  const rowBatchIds = rows.map((r) => Number(r.batch_id));
  if (new Set(rowBatchIds).size !== rowBatchIds.length) return { ok: false, status: 400, error: "Duplicate batch in order" };
  if (p.batchIds.length && rowBatchIds.some((id) => !p.batchIds.includes(id))) {
    return { ok: false, status: 400, error: "Order batches do not match" };
  }

  const [cycleRes, planRes, batchRes, enrollRes] = await Promise.all([
    supabase.from("plan_cycles").select("*").eq("organization_id", p.orgId).order("start_date"),
    supabase.from("subscription_plans").select("id, name, total_regular_cycles, total_grid_cycles").eq("id", planIds[0]).maybeSingle(),
    supabase.from("batches").select("id, name, style_base").in("id", rowBatchIds),
    supabase.from("enrollments").select("id, batch_id, end_date, batches(style_base)").eq("student_id", p.studentId).order("end_date", { ascending: false }),
  ]);
  const planCycles = (cycleRes.data || []) as PlanCycle[];
  const batches = batchRes.data || [];
  if (batches.length !== rowBatchIds.length) return { ok: false, status: 400, error: "Unknown batch in order" };
  const studentEnrollments = (enrollRes.data || []).map((e: any) => ({ batch_id: e.batch_id, end_date: e.end_date, style_base: e.batches?.style_base, id: e.id }));

  let coveredCycleIdsByBatch: Record<number, number[]> = {};
  if (kind === "add_batch") {
    const activeBatchIds = studentEnrollments.filter((e: any) => e.end_date >= pricingDate).map((e: any) => e.batch_id);
    if (activeBatchIds.length > 0) {
      const { data: cycles } = await supabase
        .from("enrollment_cycles").select("batch_id, cycle_id").eq("student_id", p.studentId).in("batch_id", activeBatchIds);
      coveredCycleIdsByBatch = {};
      (cycles || []).forEach((row: any) => {
        (coveredCycleIdsByBatch[row.batch_id] ||= []).push(row.cycle_id);
      });
    }
    // Extensions may only touch this student's own active enrollments.
    const ownIds = new Set(studentEnrollments.map((e: any) => e.id));
    if ((data.existing_extensions || []).some((ext: any) => !ownIds.has(Number(ext.enrollment_id)))) {
      return { ok: false, status: 400, error: "Extension does not belong to this student" };
    }
  }

  const priced = priceOrder({
    kind,
    today: pricingDate,
    planCycles,
    plan: planRes.data,
    batches,
    studentEnrollments,
    coveredCycleIdsByBatch,
    startCycleId: rows[0].start_cycle_id,
    dropInAdjustmentAmount,
  });
  if (priced.ok === false) return { ok: false, status: 400, error: priced.error };

  data.enrollments = rows.map((r) => ({ ...r, student_id: p.studentId, organization_id: p.orgId }));
  return { ok: true, kind, total: priced.total, subtotal: priced.subtotal, gst: priced.gst, enrollmentData: data, pricingDate };
}
