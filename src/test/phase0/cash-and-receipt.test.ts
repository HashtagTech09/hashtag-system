// Extra findings: send-cash-confirmation was an open mail relay that trusted the browser's
// recipients, link, amount and HTML; cash tokens were readable with the anon key, which let
// anyone confirm their own cash enrollment and load any cash receipt (get-receipt-data).
import { describe, expect, it, vi } from "vitest";
import { buildCashConfirmationEmail, cashRequestPreview, createCashRequest, escapeHtml, type CashRequestDeps } from "../../../supabase/functions/_shared/cashRequest.ts";
import { priceOrderFromDb } from "../../../supabase/functions/_shared/orderPricing.ts";
import { receiptPrecheck, receiptProofMatches } from "../../../supabase/functions/_shared/receiptProof.ts";
import { FakeSupabase } from "./fakeSupabase";

const SITE = "https://hashtag-system.vercel.app";

function seed() {
  return new FakeSupabase({
    students: [{ id: 1, name: "<script>alert(1)</script> Asha", phone: "9876543210", user_id: 10 }],
    batches: [{ id: 7, name: "Hip Hop L1", instructor_id: 60, instructor_2_id: null, studios: { dreamcatcher_id: 61, wingperson_id: null } }],
    batch_sessions: [{ id: 44, batch_id: 7, start_time: "18:00", end_time: "19:00" }],
    system_settings: [],
    users: [
      { id: 60, name: "Instructor", email: "instructor@studio.test" },
      { id: 61, name: "Dreamcatcher", email: "DC@studio.test" },
    ],
    user_roles: [],
    cash_payment_requests: [],
    notification_log: [],
    drop_ins: [],
  });
}

function deps(db: FakeSupabase, over: Partial<CashRequestDeps> = {}) {
  const sendEmail = vi.fn(async () => ({ ok: true }));
  const d: CashRequestDeps = {
    supabase: db,
    orgId: 1,
    testMode: false,
    siteUrl: SITE,
    authorize: async () => ({ ok: true, via: "parent", session: { phone: "9876543210", exp: Date.now() + 1000, v: 1 } }),
    price: (p) => priceOrderFromDb(db, p),
    sendEmail,
    ...over,
  };
  return { d, sendEmail };
}

const dropInBody = (finalAmount: number) => ({
  student_id: 1,
  batch_ids: [7],
  final_amount: finalAmount,
  item_label: "Hip Hop L1, Sat 12 Dec 18:00",
  enrollment_data: { drop_in: { batch_session_id: 44, student_id: 1, amount: 1 } },
  // Old clients sent these; the server must ignore them.
  recipients: [{ email: "attacker@evil.test" }],
  confirmation_url: "https://evil.test/phish",
});

describe("send-cash-confirmation: server-built cash requests", () => {
  it("prices on the server, mails batch staff only, and builds its own link", async () => {
    const db = seed();
    const { d, sendEmail } = deps(db);
    const res = await createCashRequest(d, dropInBody(760));
    expect(res.status).toBe(200);
    const [row] = db.rows("cash_payment_requests");
    expect(row).toMatchObject({ student_id: 1, amount: 644, gst: 116, final_amount: 760, staff_user_id: 60, recipient_user_ids: [60, 61] });
    expect(row.enrollment_data.drop_in).toMatchObject({ student_id: 1, amount: 644, batch_session_id: 44 });

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html] = sendEmail.mock.calls[0] as unknown as [string[], string, string];
    expect(to).toEqual(["instructor@studio.test", "DC@studio.test"]);
    expect(html).toContain(`${SITE}/confirm-cash?token=${row.token}`);
    expect(html).not.toContain("evil.test");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(subject).toContain("₹760");
  });

  it("never returns the token or link outside test mode", async () => {
    const db = seed();
    const res = await createCashRequest(deps(db).d, dropInBody(760));
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(db.rows("cash_payment_requests")[0].token);
    expect((res.body as any).confirmation_url).toBeUndefined();
  });

  it("test mode returns the link for the tester and sends no email", async () => {
    const db = seed();
    const { d, sendEmail } = deps(db, { testMode: true });
    const res = await createCashRequest(d, dropInBody(760));
    expect(res.body).toMatchObject({ success: true, test_mode: true, confirmation_url: `${SITE}/confirm-cash?token=tok-1` });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.rows("notification_log")[0].status).toBe("test_logged");
  });

  it("refuses a lower amount than the server price (gap 2) and stores nothing", async () => {
    const db = seed();
    const res = await createCashRequest(deps(db).d, dropInBody(1));
    expect(res).toMatchObject({ status: 409, body: { success: false, expected_amount: 760 } });
    expect(db.rows("cash_payment_requests")).toHaveLength(0);
  });

  it("refuses a caller without an OTP session or staff login", async () => {
    const db = seed();
    const { d, sendEmail } = deps(db, { authorize: async () => ({ ok: false, status: 401, error: "Verify your phone with the WhatsApp OTP first" }) });
    const res = await createCashRequest(d, dropInBody(760));
    expect(res.status).toBe(401);
    expect(db.rows("cash_payment_requests")).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("cancels the request when the email cannot be sent", async () => {
    const db = seed();
    const { d } = deps(db, { sendEmail: async () => ({ ok: false, error: "resend down" }) });
    const res = await createCashRequest(d, dropInBody(760));
    expect(res.status).toBe(502);
    expect(db.rows("cash_payment_requests")[0].status).toBe("cancelled");
    expect(db.rows("notification_log")[0].status).toBe("failed");
  });

  it("falls back to managers when a batch has no instructor or studio lead, and fails if nobody has email", async () => {
    const db = seed();
    db.rows("batches")[0] = { id: 7, name: "Hip Hop L1", instructor_id: null, studios: null };
    db.rows("user_roles").push({ id: 1, user_id: 60, organization_id: 1, roles: { name: "manager" } });
    expect((await createCashRequest(deps(db).d, dropInBody(760))).status).toBe(200);

    const empty = seed();
    empty.rows("batches")[0] = { id: 7, name: "Hip Hop L1", instructor_id: null, studios: null };
    expect((await createCashRequest(deps(empty).d, dropInBody(760))).status).toBe(422);
  });

  it("escapes every field placed in the email", () => {
    expect(escapeHtml(`"><img src=x onerror=1>`)).toBe("&quot;&gt;&lt;img src=x onerror=1&gt;");
    const { html, subject } = buildCashConfirmationEmail({ studentName: "A\r\nBcc: x", total: 1234, itemLabel: "<b>", url: `${SITE}/confirm-cash?token=a"b`, expiresInMinutes: 10 });
    expect(subject).not.toMatch(/[\r\n]/);
    expect(html).toContain("&lt;b&gt;");
    expect(html).toContain('token=a&quot;b"');
  });
});

describe("confirm-cash-payment preview (replaces the anon read on /confirm-cash)", () => {
  it("shows the request by token without returning the token", async () => {
    const db = seed();
    await createCashRequest(deps(db).d, dropInBody(760));
    const res = await cashRequestPreview(db, "tok-1");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ student_name: "<script>alert(1)</script> Asha", staff_name: "Instructor", batch_names: ["Hip Hop L1"] });
    expect((res.body as any).request).toMatchObject({ final_amount: 760, is_drop_in: true, status: "pending" });
    expect(JSON.stringify(res.body)).not.toContain("tok-1");
  });

  it("an unknown token is not found", async () => {
    expect((await cashRequestPreview(seed(), "nope")).status).toBe(404);
    expect((await cashRequestPreview(seed(), "")).status).toBe(400);
  });
});

describe("get-receipt-data proof", () => {
  const razorpayPayment = { status: "success", payment_mode: "razorpay", student_id: 1, amount: 3000, gst: 540, final_amount: 3540, gateway_payment_id: "pay_1", gateway_order_id: "order_1" };
  const cashPayment = { status: "success", payment_mode: "cash", student_id: 1, amount: 644, gst: 116, final_amount: 760, gateway_payment_id: null, gateway_order_id: null };
  const confirmedCash = { student_id: 1, amount: 644, gst: 116, final_amount: 760, status: "confirmed" };

  it("needs the payment's own Razorpay id or order id", () => {
    expect(receiptProofMatches(razorpayPayment, { gateway_payment_id: "pay_1" }, null)).toBe(true);
    expect(receiptProofMatches(razorpayPayment, { order_id: "order_1" }, null)).toBe(true);
    expect(receiptProofMatches(razorpayPayment, { gateway_payment_id: "pay_2" }, null)).toBe(false);
    expect(receiptProofMatches(razorpayPayment, {}, null)).toBe(false);
  });

  it("a cash payment with no gateway ids is not matched by empty Razorpay proof", () => {
    expect(receiptProofMatches(cashPayment, { gateway_payment_id: "", order_id: "" }, null)).toBe(false);
    expect(receiptProofMatches(cashPayment, { gateway_payment_id: null as any }, null)).toBe(false);
  });

  it("cash needs a confirmed request for the same student and amounts", () => {
    expect(receiptProofMatches(cashPayment, { cash_token: "t" }, confirmedCash)).toBe(true);
    expect(receiptProofMatches(cashPayment, { cash_token: "t" }, { ...confirmedCash, status: "pending" })).toBe(false);
    expect(receiptProofMatches(cashPayment, { cash_token: "t" }, { ...confirmedCash, student_id: 2 })).toBe(false);
    expect(receiptProofMatches(cashPayment, { cash_token: "t" }, { ...confirmedCash, final_amount: 1 })).toBe(false);
    expect(receiptProofMatches(cashPayment, {}, confirmedCash)).toBe(false);
    expect(receiptProofMatches(razorpayPayment, { cash_token: "t" }, confirmedCash)).toBe(false);
  });

  it("no receipt before success or for another student", () => {
    expect(receiptPrecheck({ ...razorpayPayment, status: "pending" }, {})).toMatchObject({ ok: false, status: 409 });
    expect(receiptPrecheck(razorpayPayment, { student_id: 2 })).toMatchObject({ ok: false, status: 403 });
    expect(receiptPrecheck(razorpayPayment, { student_id: 1 })).toEqual({ ok: true });
  });
});
