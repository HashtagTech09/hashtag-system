// One completion path for a captured Razorpay payment, used by BOTH razorpay-webhook and
// confirm-razorpay-payment (Phase 0, gap 6). Whoever claims the pending_enrollments row
// first does the work; the other caller sees "processing" or "completed" and does nothing.
// A claim left in "processing" for more than STALE_CLAIM_MS can be taken over.
// The Supabase client is injected so tests can use a fake client.

import { isUnderpaid } from "./fees.ts";

export const STALE_CLAIM_MS = 5 * 60 * 1000;

export type CompletionResult =
  | { completed: true }
  | { already_completed: true; repaired_side_effects: boolean }
  | { pending: true; error: string }
  | { amount_mismatch: true; error: string }
  | { no_pending_enrollment: true };

function getCycleId(cycle: any) { return cycle?.cycle_id ?? cycle?.cycleId ?? null; }
function getCycleType(cycle: any) { return cycle?.cycle_type ?? cycle?.cycleType ?? "regular"; }

async function fillMissingPreviousBatchIds(supabase: any, records: any[]) {
  const resolved: any[] = [];
  for (const record of records) {
    if (record.previous_batch_id || (record.status_type !== "REN" && record.status_type !== "REV")) {
      resolved.push(record);
      continue;
    }
    const { data: previousRows } = await supabase
      .from("enrollments")
      .select("batch_id, end_date")
      .eq("student_id", record.student_id)
      .lt("end_date", record.start_date)
      .order("end_date", { ascending: false });
    const latestEndDate = previousRows?.[0]?.end_date || null;
    const previousBatchIds = latestEndDate
      ? (previousRows || []).filter((row: any) => row.end_date === latestEndDate).map((row: any) => row.batch_id)
      : [];
    resolved.push({
      ...record,
      previous_batch_id: previousBatchIds.includes(record.batch_id) ? record.batch_id : previousBatchIds[0] ?? null,
    });
  }
  return resolved;
}

async function insertMissingCycles(supabase: any, rows: any[]) {
  const valid = rows.filter((row) => row.cycle_id);
  const missing: any[] = [];
  for (const row of valid) {
    const { data: existing } = await supabase
      .from("enrollment_cycles")
      .select("id")
      .eq("enrollment_id", row.enrollment_id)
      .eq("cycle_id", row.cycle_id)
      .maybeSingle();
    if (!existing) missing.push(row);
  }
  if (missing.length > 0) {
    const { error } = await supabase.from("enrollment_cycles").insert(missing);
    if (error) throw error;
  }
}

export async function ensureDropInBooked(supabase: any, payment: any, data: any) {
  if (!data?.drop_in) return;
  const { data: existing, error: existingErr } = await supabase
    .from("drop_ins").select("id").eq("payment_id", payment.id).maybeSingle();
  if (existingErr) throw existingErr;
  if (existing) return;
  const dropIn = data.drop_in;
  const { error } = await supabase.from("drop_ins").insert({
    organization_id: dropIn.organization_id || payment.organization_id,
    student_id: payment.student_id,
    batch_session_id: dropIn.batch_session_id,
    amount: payment.amount ?? dropIn.amount,
    payment_id: payment.id,
  });
  if (error) throw error;
}

export async function applyDropInAdjustment(supabase: any, payment: any, data: any) {
  const adjustment = data?.drop_in_adjustment;
  if (!adjustment?.drop_in_id) return;
  const update: Record<string, unknown> = {
    is_adjusted: true,
    adjusted_at: new Date().toISOString(),
    adjusted_payment_id: payment.id,
  };
  if (adjustment.adjusted_amount !== undefined && adjustment.adjusted_amount !== null) {
    update.adjusted_amount = adjustment.adjusted_amount;
  }
  const { error } = await supabase
    .from("drop_ins")
    .update(update)
    .eq("id", adjustment.drop_in_id)
    .eq("student_id", payment.student_id)
    .eq("is_adjusted", false);
  if (error) throw error;
}

async function applyEnrollmentData(supabase: any, payment: any, data: any) {
  await ensureDropInBooked(supabase, payment, data);

  let inserted: any[] = [];
  const { data: existingEnrollments } = await supabase.from("enrollments").select("*").eq("payment_id", payment.id);
  if (existingEnrollments?.length) {
    inserted = existingEnrollments;
  } else if (data.enrollments?.length) {
    const rows = await fillMissingPreviousBatchIds(supabase, data.enrollments.map((e: any) => ({
      ...e,
      student_id: payment.student_id,
      payment_id: payment.id,
    })));
    const { data: created, error } = await supabase.from("enrollments").insert(rows).select();
    if (error) throw error;
    inserted = created || [];
  }

  if (inserted.length > 0 && data.enrollment_cycles_template?.length) {
    for (const enrollment of inserted) {
      await insertMissingCycles(supabase, data.enrollment_cycles_template.map((c: any) => ({
        enrollment_id: enrollment.id,
        student_id: enrollment.student_id,
        batch_id: enrollment.batch_id,
        cycle_id: getCycleId(c),
        cycle_type: getCycleType(c),
      })));
    }
  }

  if (data.existing_extensions?.length) {
    for (const ext of data.existing_extensions) {
      if (ext.missing_cycles?.length) {
        await insertMissingCycles(supabase, ext.missing_cycles.map((c: any) => ({
          enrollment_id: ext.enrollment_id,
          student_id: payment.student_id,
          batch_id: ext.batch_id,
          cycle_id: getCycleId(c),
          cycle_type: getCycleType(c),
        })));
      }
      const update: Record<string, unknown> = {};
      if (ext.end_date) update.end_date = ext.end_date;
      if (ext.end_cycle_id) update.end_cycle_id = ext.end_cycle_id;
      if (Object.keys(update).length > 0) {
        const { error } = await supabase
          .from("enrollments").update(update).eq("id", ext.enrollment_id).eq("student_id", payment.student_id);
        if (error) throw error;
      }
    }
  }

  if (data.payment_allocations?.length) {
    const { data: existingAlloc } = await supabase.from("payment_allocations").select("id").eq("payment_id", payment.id).limit(1);
    if (!existingAlloc?.length) {
      const { error } = await supabase.from("payment_allocations").insert(
        data.payment_allocations.map((a: any) => ({
          payment_id: payment.id,
          batch_id: a.batch_id,
          studio_id: a.studio_id || null,
          allocated_amount: a.allocated_amount,
          is_primary: a.is_primary || false,
        })),
      );
      if (error) throw error;
    }
  }

  await applyDropInAdjustment(supabase, payment, data);
}

/**
 * Complete a captured Razorpay payment exactly once.
 * `rzpPayment` is the Razorpay payment entity (amount and fee in paise).
 */
export async function completeRazorpayPayment(supabase: any, payment: any, rzpPayment: any, now = Date.now()): Promise<CompletionResult> {
  // Gap 2: compare what was actually paid with what the server priced.
  const expected = Number(payment.expected_amount ?? payment.final_amount);
  if (rzpPayment.currency && rzpPayment.currency !== "INR") {
    await supabase.from("pending_enrollments").update({ status: "review_amount_mismatch" }).eq("payment_id", payment.id).eq("status", "pending");
    return { amount_mismatch: true, error: `Unexpected currency ${rzpPayment.currency}` };
  }
  if (isUnderpaid(rzpPayment.amount, expected)) {
    await supabase.from("pending_enrollments").update({ status: "review_amount_mismatch" }).eq("payment_id", payment.id).eq("status", "pending");
    return { amount_mismatch: true, error: `Paid ${Number(rzpPayment.amount) / 100} is less than the fee ${expected}` };
  }

  const rzpFee = Number(rzpPayment.fee || 0) / 100;
  const rzpAmount = Number(rzpPayment.amount || 0) / 100;
  const { error: payErr } = await supabase
    .from("payments")
    .update({ status: "success", gateway_payment_id: rzpPayment.id, net_amount: rzpAmount - rzpFee })
    .eq("id", payment.id);
  if (payErr) throw payErr;

  const staleBefore = new Date(now - STALE_CLAIM_MS).toISOString();
  const { data: claimed, error: claimErr } = await supabase
    .from("pending_enrollments")
    .update({ status: "processing", claimed_at: new Date(now).toISOString() })
    .eq("payment_id", payment.id)
    .or(`status.eq.pending,and(status.eq.processing,claimed_at.lt.${staleBefore})`)
    .select()
    .maybeSingle();
  if (claimErr) throw claimErr;

  if (!claimed) {
    const { data: current } = await supabase
      .from("pending_enrollments").select("status, enrollment_data").eq("payment_id", payment.id).maybeSingle();
    if (!current) return { no_pending_enrollment: true };
    if (current.status === "completed") {
      await ensureDropInBooked(supabase, payment, current.enrollment_data || {});
      await applyDropInAdjustment(supabase, payment, current.enrollment_data || {});
      return { already_completed: true, repaired_side_effects: true };
    }
    if (current.status === "review_amount_mismatch") {
      return { amount_mismatch: true, error: "Payment is held for amount review" };
    }
    return { pending: true, error: "Payment confirmation is already being processed" };
  }

  try {
    await applyEnrollmentData(supabase, payment, claimed.enrollment_data || {});
    const { error } = await supabase.from("pending_enrollments").update({ status: "completed" }).eq("id", claimed.id);
    if (error) throw error;
    return { completed: true };
  } catch (error) {
    await supabase.from("pending_enrollments").update({ status: "pending" }).eq("id", claimed.id).eq("status", "processing");
    throw error;
  }
}
