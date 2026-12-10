// Phase 0 gap 2 (browser could save success; paid amount never compared with the fee) and
// gap 6 (webhook and confirm step could both process one payment).
import { describe, expect, it } from "vitest";
import { isUnderpaid } from "../../../supabase/functions/_shared/fees.ts";
import { completeRazorpayPayment, STALE_CLAIM_MS } from "../../../supabase/functions/_shared/razorpayCompletion.ts";
import { FakeSupabase } from "./fakeSupabase";

const PAYMENT = { id: 900, organization_id: 1, student_id: 1, amount: 3000, gst: 540, final_amount: 3540, expected_amount: 3540, status: "pending" };

function seed(pendingOverrides: Record<string, unknown> = {}) {
  return new FakeSupabase({
    payments: [{ ...PAYMENT }],
    pending_enrollments: [{
      id: 1,
      payment_id: PAYMENT.id,
      status: "pending",
      claimed_at: null,
      enrollment_data: {
        enrollments: [{ student_id: 999, batch_id: 7, status_type: "NEW", start_date: "2026-12-14", end_date: "2027-01-10" }],
        enrollment_cycles_template: [{ cycle_id: 31, cycle_type: "regular" }],
        payment_allocations: [{ batch_id: 7, allocated_amount: 3540, is_primary: true }],
      },
      ...pendingOverrides,
    }],
    enrollments: [],
    enrollment_cycles: [],
    payment_allocations: [],
    drop_ins: [],
  });
}

const captured = (rupees: number, extra: Record<string, unknown> = {}) => ({
  id: "pay_TEST1",
  order_id: "order_TEST1",
  amount: Math.round(rupees * 100),
  fee: 8000,
  currency: "INR",
  status: "captured",
  ...extra,
});

describe("gap 2: paid amount is compared with the server price", () => {
  it("isUnderpaid compares paise with rupees", () => {
    expect(isUnderpaid(354000, 3540)).toBe(false);
    expect(isUnderpaid(353999, 3540)).toBe(true);
    expect(isUnderpaid(100, 3540)).toBe(true);
    expect(isUnderpaid(400000, 3540)).toBe(false);
  });

  it("an underpaid capture is held for review: no success, no enrollment", async () => {
    const db = seed();
    const result = await completeRazorpayPayment(db, { ...PAYMENT }, captured(1));
    expect(result).toMatchObject({ amount_mismatch: true });
    expect(db.rows("payments")[0].status).toBe("pending");
    expect(db.rows("pending_enrollments")[0].status).toBe("review_amount_mismatch");
    expect(db.rows("enrollments")).toHaveLength(0);
  });

  it("a held payment stays held on the next webhook retry", async () => {
    const db = seed();
    await completeRazorpayPayment(db, { ...PAYMENT }, captured(1));
    const retry = await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540));
    expect(retry).toMatchObject({ amount_mismatch: true });
    expect(db.rows("enrollments")).toHaveLength(0);
  });

  it("a non-INR capture is held", async () => {
    const db = seed();
    expect(await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540, { currency: "USD" }))).toMatchObject({ amount_mismatch: true });
    expect(db.rows("enrollments")).toHaveLength(0);
  });

  it("falls back to final_amount for orders created before expected_amount existed", async () => {
    const db = seed();
    const legacy = { ...PAYMENT, expected_amount: null };
    expect(await completeRazorpayPayment(db, legacy, captured(3539))).toMatchObject({ amount_mismatch: true });
  });

  it("the full amount completes: success, net amount, enrollment on the payment's student", async () => {
    const db = seed();
    const result = await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540));
    expect(result).toEqual({ completed: true });
    const pay = db.rows("payments")[0];
    expect(pay).toMatchObject({ status: "success", gateway_payment_id: "pay_TEST1", net_amount: 3460 });
    const [enrollment] = db.rows("enrollments");
    expect(enrollment).toMatchObject({ student_id: 1, batch_id: 7, payment_id: 900 });
    expect(db.rows("enrollment_cycles")).toHaveLength(1);
    expect(db.rows("payment_allocations")).toHaveLength(1);
    expect(db.rows("pending_enrollments")[0].status).toBe("completed");
  });
});

describe("gap 6: webhook and confirm step complete a payment once", () => {
  it("two callers at the same moment insert the enrollment once", async () => {
    const db = seed();
    const [a, b] = await Promise.all([
      completeRazorpayPayment(db, { ...PAYMENT }, captured(3540)),
      completeRazorpayPayment(db, { ...PAYMENT }, captured(3540)),
    ]);
    const outcomes = [a, b].map((r) => Object.keys(r)[0]).sort();
    expect(outcomes).toContain("completed");
    expect(outcomes.filter((o) => o === "completed")).toHaveLength(1);
    expect(db.rows("enrollments")).toHaveLength(1);
    expect(db.rows("enrollment_cycles")).toHaveLength(1);
    expect(db.rows("payment_allocations")).toHaveLength(1);
  });

  it("a later caller sees already_completed and adds nothing", async () => {
    const db = seed();
    await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540));
    const again = await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540));
    expect(again).toMatchObject({ already_completed: true });
    expect(db.rows("enrollments")).toHaveLength(1);
  });

  it("a fresh claim held by the other caller is left alone", async () => {
    const db = seed({ status: "processing", claimed_at: new Date().toISOString() });
    expect(await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540))).toMatchObject({ pending: true });
    expect(db.rows("enrollments")).toHaveLength(0);
  });

  it("a claim older than 5 minutes (crashed caller) is taken over and completed", async () => {
    const db = seed({ status: "processing", claimed_at: new Date(Date.now() - STALE_CLAIM_MS - 60000).toISOString() });
    expect(await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540))).toEqual({ completed: true });
    expect(db.rows("enrollments")).toHaveLength(1);
  });

  it("a failure part way releases the claim so a retry can finish", async () => {
    const db = seed();
    db.failInsert.enrollments = "insert failed";
    await expect(completeRazorpayPayment(db, { ...PAYMENT }, captured(3540))).rejects.toBeTruthy();
    expect(db.rows("pending_enrollments")[0].status).toBe("pending");
    delete db.failInsert.enrollments;
    expect(await completeRazorpayPayment(db, { ...PAYMENT }, captured(3540))).toEqual({ completed: true });
    expect(db.rows("enrollments")).toHaveLength(1);
  });

  it("a drop-in is booked once, for the payment's student and amount", async () => {
    const db = seed({
      enrollment_data: { drop_in: { batch_session_id: 44, student_id: 999, amount: 1, organization_id: 1 } },
    });
    const dropPayment = { ...PAYMENT, amount: 644, gst: 116, final_amount: 760, expected_amount: 760 };
    db.rows("payments")[0] = { ...dropPayment };
    await Promise.all([
      completeRazorpayPayment(db, dropPayment, captured(760)),
      completeRazorpayPayment(db, dropPayment, captured(760)),
    ]);
    expect(db.rows("drop_ins")).toHaveLength(1);
    expect(db.rows("drop_ins")[0]).toMatchObject({ student_id: 1, amount: 644, batch_session_id: 44 });
  });
});
