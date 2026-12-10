// Who may load a receipt (get-receipt-data). Pure, so it is unit-tested.
// A receipt is shown only for a successful payment, and only to a caller holding proof:
//   * Razorpay: the gateway payment id or order id that checkout returned to that browser.
//   * Cash: the confirmation token of a confirmed cash request for the same student and amounts.
// The cash token was readable by anyone with the anon key until Phase 0 closed
// cash_payment_requests (migration 20261210091000); the check itself is unchanged.

export type ReceiptPayment = {
  status: string;
  payment_mode?: string | null;
  student_id: number;
  amount?: number | string | null;
  gst?: number | string | null;
  final_amount?: number | string | null;
  gateway_payment_id?: string | null;
  gateway_order_id?: string | null;
};

export type ReceiptProof = { student_id?: unknown; gateway_payment_id?: unknown; order_id?: unknown; cash_token?: unknown };

export type CashRequestProof = {
  student_id: number;
  amount: number | string;
  gst: number | string;
  final_amount: number | string;
  status: string;
} | null;

export type ProofDecision = { ok: true } | { ok: false; status: number; error: string };

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function receiptPrecheck(payment: ReceiptPayment, proof: ReceiptProof): ProofDecision {
  if (proof.student_id && Number(proof.student_id) !== Number(payment.student_id)) {
    return { ok: false, status: 403, error: "Receipt does not match this student" };
  }
  if (payment.status !== "success") return { ok: false, status: 409, error: "Receipt is available only after payment is confirmed" };
  return { ok: true };
}

export function receiptProofMatches(payment: ReceiptPayment, proof: ReceiptProof, cashRequest: CashRequestProof): boolean {
  const razorpay = Boolean(
    (nonEmpty(proof.gateway_payment_id) && payment.gateway_payment_id === proof.gateway_payment_id)
    || (nonEmpty(proof.order_id) && payment.gateway_order_id === proof.order_id),
  );
  if (razorpay) return true;
  if (!nonEmpty(proof.cash_token) || payment.payment_mode !== "cash" || !cashRequest) return false;
  return cashRequest.status === "confirmed"
    && Number(cashRequest.student_id) === Number(payment.student_id)
    && Number(cashRequest.amount) === Number(payment.amount)
    && Number(cashRequest.gst) === Number(payment.gst)
    && Number(cashRequest.final_amount) === Number(payment.final_amount);
}
