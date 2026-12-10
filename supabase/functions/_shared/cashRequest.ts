// Cash approval requests, created on the server (Phase 0, gaps 1 and 2, and the
// send-cash-confirmation finding).
//
// Before: the browser inserted cash_payment_requests with its own amount, read the secret
// token back with the anon key, and asked send-cash-confirmation to mail any recipients,
// any link and any HTML it liked. Anyone could read every pending token (anon SELECT) and
// confirm their own cash enrollment.
// Now: the browser sends only what it wants to buy. The server checks the caller (parent
// OTP session or staff), prices the order, picks recipients from the batch, stores the
// request, and mails a link it builds itself. The token never goes back to the browser,
// except in test mode, where the page shows the link so the tester can confirm it.
// Dependencies are injected so this file has no remote imports and runs under vitest.

import type { StudentAccess } from "./access.ts";
import type { PricedOrder } from "./orderPricing.ts";

export const CASH_REQUEST_TTL_MINUTES = 10;

export type CashRecipient = { id: number; name: string | null; email: string };

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function oneLine(value: unknown): string {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

export function formatRupees(amount: number): string {
  return Math.round(Number(amount) || 0).toLocaleString("en-IN");
}

export function confirmationUrl(siteUrl: string, token: string): string {
  return `${siteUrl.replace(/\/$/, "")}/confirm-cash?token=${encodeURIComponent(token)}`;
}

export function buildCashConfirmationEmail(p: {
  studentName: string;
  total: number;
  itemLabel: string;
  url: string;
  expiresInMinutes: number;
}): { subject: string; html: string } {
  const amount = formatRupees(p.total);
  const subject = `Cash Payment Confirmation - ${oneLine(p.studentName) || "Student"} - ₹${amount}`;
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="font-family:Arial,sans-serif;background:#f9f9f9;padding:20px">
<div style="max-width:500px;margin:0 auto;background:#fff;border-radius:12px;padding:30px;box-shadow:0 2px 10px rgba(0,0,0,0.08)">
  <div style="text-align:center;margin-bottom:20px">
    <h1 style="color:#7c3aed;margin:0;font-size:24px">Hashtag</h1>
    <p style="color:#888;font-size:13px;margin:4px 0">Cash Payment Confirmation</p>
  </div>
  <hr style="border:none;border-top:1px solid #eee;margin:16px 0">
  <p style="font-size:14px;color:#333">Hi team,</p>
  <p style="font-size:14px;color:#333">A student has requested a cash payment confirmation:</p>
  <table style="width:100%;font-size:14px;color:#333;margin:16px 0">
    <tr><td style="padding:8px 0;color:#888">Student</td><td style="padding:8px 0;text-align:right;font-weight:600">${escapeHtml(p.studentName) || "—"}</td></tr>
    <tr><td style="padding:8px 0;color:#888">For</td><td style="padding:8px 0;text-align:right">${escapeHtml(p.itemLabel) || "—"}</td></tr>
    <tr><td style="padding:8px 0;color:#888">Amount</td><td style="padding:8px 0;text-align:right;font-weight:600;color:#7c3aed">₹${escapeHtml(amount)}</td></tr>
  </table>
  <div style="text-align:center;margin:24px 0">
    <a href="${escapeHtml(p.url)}" style="display:inline-block;background:#7c3aed;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px">Confirm Payment</a>
  </div>
  <p style="font-size:12px;color:#aaa;text-align:center">Click the button above to review and confirm the cash payment. This link expires in ${Number(p.expiresInMinutes) || CASH_REQUEST_TTL_MINUTES} minutes.</p>
</div>
</body></html>`;
  return { subject, html };
}

/** Batch instructors and the studio's dreamcatcher / wingperson; managers if none. Email required. */
export async function resolveCashRecipients(supabase: any, orgId: number, batchIds: number[]): Promise<CashRecipient[]> {
  if (batchIds.length === 0) return [];
  const { data: batchRows } = await supabase
    .from("batches")
    .select("id, instructor_id, instructor_2_id, studios(dreamcatcher_id, wingperson_id)")
    .in("id", batchIds);
  const ids = new Set<number>();
  (batchRows || []).forEach((b: any) => {
    [b.instructor_id, b.instructor_2_id, b.studios?.dreamcatcher_id, b.studios?.wingperson_id]
      .filter(Boolean)
      .forEach((id: number) => ids.add(Number(id)));
  });
  if (ids.size === 0) {
    const { data: managers } = await supabase
      .from("user_roles")
      .select("user_id, roles!inner(name)")
      .eq("organization_id", orgId)
      .eq("roles.name", "manager");
    (managers || []).forEach((row: any) => ids.add(Number(row.user_id)));
  }
  if (ids.size === 0) return [];
  const { data: users } = await supabase.from("users").select("id, name, email").in("id", Array.from(ids));
  const byEmail = new Map<string, CashRecipient>();
  (users || []).forEach((u: any) => {
    const email = String(u.email || "").trim();
    if (email && !byEmail.has(email.toLowerCase())) byEmail.set(email.toLowerCase(), { id: u.id, name: u.name ?? null, email });
  });
  return Array.from(byEmail.values());
}

export type CashRequestDeps = {
  supabase: any;
  orgId: number;
  testMode: boolean;
  siteUrl: string;
  authorize: (studentId: number) => Promise<StudentAccess>;
  price: (p: { studentId: number; orgId: number; batchIds: number[]; enrollmentData: any; clientDate?: string | null; testMode: boolean }) => Promise<PricedOrder>;
  sendEmail: (to: string[], subject: string, html: string) => Promise<{ ok: boolean; error?: string }>;
  now?: number;
};

export type CashRequestInput = {
  student_id?: unknown;
  batch_ids?: unknown;
  enrollment_data?: unknown;
  final_amount?: unknown;
  item_label?: unknown;
  date?: unknown;
};

export type CashRequestResult =
  | { status: 200; body: { success: true; cash_request_id: number; test_mode: boolean; confirmation_url?: string; final_amount: number } }
  | { status: number; body: { success: false; error: string; expected_amount?: number } };

const fail = (status: number, error: string, extra: Record<string, unknown> = {}): CashRequestResult =>
  ({ status, body: { success: false, error, ...extra } } as CashRequestResult);

export async function createCashRequest(deps: CashRequestDeps, input: CashRequestInput): Promise<CashRequestResult> {
  const studentId = Number(input.student_id);
  const batchIds = Array.isArray(input.batch_ids) ? input.batch_ids.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
  if (!Number.isFinite(studentId) || studentId <= 0) return fail(400, "Valid student_id required");
  if (batchIds.length === 0) return fail(400, "batch_ids required");
  if (!input.enrollment_data || typeof input.enrollment_data !== "object") return fail(400, "enrollment_data required");

  const access = await deps.authorize(studentId);
  if (access.ok === false) return fail(access.status, access.error);

  const priced = await deps.price({
    studentId,
    orgId: deps.orgId,
    batchIds,
    enrollmentData: input.enrollment_data,
    clientDate: typeof input.date === "string" ? input.date : null,
    testMode: deps.testMode,
  });
  if (priced.ok === false) return fail(priced.status, priced.error);

  const clientTotal = Math.round(Number(input.final_amount) || 0);
  if (clientTotal < priced.total) {
    return fail(409, `The fee is Rs ${priced.total}. Please refresh the page and try again.`, { expected_amount: priced.total });
  }

  const recipients = await resolveCashRecipients(deps.supabase, deps.orgId, batchIds);
  if (recipients.length === 0) return fail(422, "No manager or instructor email is assigned to this batch. Please contact support.");

  const { data: student } = await deps.supabase.from("students").select("name").eq("id", studentId).maybeSingle();
  const studentName = String(student?.name || "Student");
  const now = deps.now ?? Date.now();
  const expiresAt = new Date(now + CASH_REQUEST_TTL_MINUTES * 60 * 1000).toISOString();

  const { data: created, error: insertErr } = await deps.supabase
    .from("cash_payment_requests")
    .insert({
      organization_id: deps.orgId,
      student_id: studentId,
      staff_user_id: recipients[0].id,
      amount: priced.subtotal,
      gst: priced.gst,
      final_amount: priced.total,
      enrollment_data: priced.enrollmentData,
      batch_ids: batchIds,
      expires_at: expiresAt,
      recipient_user_ids: recipients.map((r) => r.id),
    })
    .select("id, token")
    .single();
  if (insertErr || !created) return fail(500, insertErr?.message || "Could not create the cash request");

  const url = confirmationUrl(deps.siteUrl, created.token);
  const itemLabel = oneLine(input.item_label).slice(0, 200);
  const email = buildCashConfirmationEmail({ studentName, total: priced.total, itemLabel, url, expiresInMinutes: CASH_REQUEST_TTL_MINUTES });
  const logBase = {
    organization_id: deps.orgId,
    channel: "email",
    recipient: recipients.map((r) => r.email).join(","),
    template_name: "cash-confirmation",
    payload: { cash_request_id: created.id, student_name: studentName, amount: priced.total, item_label: itemLabel },
  };

  if (deps.testMode) {
    await deps.supabase.from("notification_log").insert({ ...logBase, status: "test_logged" });
    return { status: 200, body: { success: true, cash_request_id: created.id, test_mode: true, confirmation_url: url, final_amount: priced.total } };
  }

  const sent = await deps.sendEmail(recipients.map((r) => r.email), email.subject, email.html);
  await deps.supabase.from("notification_log").insert({
    ...logBase,
    status: sent.ok ? "sent" : "failed",
    error_message: sent.ok ? null : sent.error || null,
  });
  if (!sent.ok) {
    await deps.supabase.from("cash_payment_requests").update({ status: "cancelled" }).eq("id", created.id).eq("status", "pending");
    return fail(502, "Could not email the studio for cash approval. Please try again.");
  }
  return { status: 200, body: { success: true, cash_request_id: created.id, test_mode: false, final_amount: priced.total } };
}

/** What /confirm-cash shows before staff confirm. Looked up by the secret token only. */
export async function cashRequestPreview(supabase: any, token: string, now = Date.now()) {
  if (!token) return { status: 400, body: { error: "Missing confirmation token" } };
  const { data: request } = await supabase
    .from("cash_payment_requests")
    .select("id, student_id, staff_user_id, amount, gst, final_amount, enrollment_data, batch_ids, status, expires_at, created_at, confirmed_at")
    .eq("token", token)
    .maybeSingle();
  if (!request) return { status: 404, body: { error: "Cash payment request not found or invalid link." } };
  const batchIds = Array.isArray(request.batch_ids) ? request.batch_ids.map(Number) : [];
  const [studentRes, staffRes, batchRes] = await Promise.all([
    supabase.from("students").select("name").eq("id", request.student_id).maybeSingle(),
    supabase.from("users").select("name").eq("id", request.staff_user_id).maybeSingle(),
    batchIds.length ? supabase.from("batches").select("id, name").in("id", batchIds) : Promise.resolve({ data: [] }),
  ]);
  const expired = Boolean(request.expires_at && new Date(request.expires_at).getTime() <= now);
  return {
    status: 200,
    body: {
      request: {
        id: request.id,
        student_id: request.student_id,
        amount: request.amount,
        gst: request.gst,
        final_amount: request.final_amount,
        status: request.status,
        expires_at: request.expires_at,
        created_at: request.created_at,
        confirmed_at: request.confirmed_at,
        batch_ids: batchIds,
        is_drop_in: Boolean(request.enrollment_data?.drop_in),
      },
      expired,
      student_name: studentRes?.data?.name || "Unknown",
      staff_name: staffRes?.data?.name || "Unknown",
      batch_names: (batchRes?.data || []).map((b: any) => b.name),
    },
  };
}
