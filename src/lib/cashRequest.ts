import { supabase } from "@/integrations/supabase/client";
import { withParentToken } from "@/lib/parentSession";
import { getFunctionErrorMessage } from "@/lib/functionErrors";

export interface CashApprovalParams {
  studentId: number;
  batchIds: number[];
  enrollmentData: unknown;
  /** What the page shows the parent. The server checks it against its own price. */
  total: number;
  /** Batch or session names for the email. */
  itemLabel: string;
  date?: string;
}

export interface CashApprovalResult {
  cashRequestId: number;
  testMode: boolean;
  /** Only in test mode, so the tester can open the link. */
  confirmUrl: string | null;
  finalAmount: number;
}

/**
 * Ask the studio to approve a cash payment. The server prices the order, stores the request,
 * picks the approvers and emails them. The confirmation token stays on the server.
 */
export async function requestCashApproval(params: CashApprovalParams): Promise<CashApprovalResult> {
  const { data, error } = await supabase.functions.invoke("send-cash-confirmation", {
    body: withParentToken({
      student_id: params.studentId,
      batch_ids: params.batchIds,
      enrollment_data: params.enrollmentData,
      final_amount: params.total,
      item_label: params.itemLabel,
      date: params.date,
    }),
  });
  if (error) throw new Error(await getFunctionErrorMessage(error, "Could not send the cash request"));
  if (!data?.success) throw new Error(data?.error || "Could not send the cash request");
  return {
    cashRequestId: Number(data.cash_request_id),
    testMode: Boolean(data.test_mode),
    confirmUrl: data.test_mode ? data.confirmation_url || null : null,
    finalAmount: Number(data.final_amount),
  };
}
