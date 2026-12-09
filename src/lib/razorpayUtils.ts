import { supabase } from "@/integrations/supabase/client";
import { withParentToken } from "@/lib/parentSession";
import { getFunctionErrorMessage } from "@/lib/functionErrors";

declare global {
  interface Window {
    Razorpay: any;
  }
}

let scriptLoaded = false;

export function loadRazorpayScript(): Promise<void> {
  if (scriptLoaded && window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (document.querySelector('script[src*="checkout.razorpay.com"]')) {
      scriptLoaded = true;
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => { scriptLoaded = true; resolve(); };
    script.onerror = () => reject(new Error("Failed to load Razorpay"));
    document.body.appendChild(script);
  });
}

interface RazorpayOrderParams {
  student_id: number;
  organization_id?: number;
  batch_ids: number[];
  amount: number;
  gst: number;
  final_amount: number;
  enrollment_data: any;
  student_name: string;
  student_phone: string;
  batch_names: string;
  plan_name: string;
  description?: string;
  date?: string;
}

interface RazorpayCheckoutOptions {
  orderParams: RazorpayOrderParams;
  /** Kept for callers; confirmation now always completes through confirm-razorpay-payment. */
  waitForWebhook?: boolean;
  onSuccess: (details?: { paymentId?: number; orderId?: string; gatewayPaymentId?: string; gatewaySignature?: string }) => void | Promise<void>;
  onFailure: (error: string) => void;
}

async function confirmRazorpayPayment(
  params: { paymentId: number; orderId: string; gatewayPaymentId: string; gatewaySignature: string },
  timeoutMs = 90000,
) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const { data, error } = await supabase.functions.invoke("confirm-razorpay-payment", {
      body: {
        payment_id: params.paymentId,
        razorpay_order_id: params.orderId,
        razorpay_payment_id: params.gatewayPaymentId,
        razorpay_signature: params.gatewaySignature,
      },
    });

    if (error) throw new Error(await getFunctionErrorMessage(error, "Could not confirm Razorpay payment"));
    if (data?.success) return data;
    if (!data?.pending) throw new Error(data?.error || "Could not confirm Razorpay payment");

    await new Promise(resolve => setTimeout(resolve, 2000));
  }

  throw new Error("Payment was received, but Razorpay capture confirmation is still pending. Please refresh in a minute.");
}

export async function initiateRazorpayPayment({ orderParams, waitForWebhook = false, onSuccess, onFailure }: RazorpayCheckoutOptions) {
  try {
    await loadRazorpayScript();

    // parent_token proves the OTP-verified phone owns this student; staff are known by their login.
    const { data, error } = await supabase.functions.invoke("create-razorpay-order", {
      body: withParentToken({ ...orderParams }),
    });

    if (error) {
      throw new Error(await getFunctionErrorMessage(error, "Failed to create order"));
    }

    if (data?.error) {
      throw new Error(data.error);
    }

    const { order_id, razorpay_key_id, amount, payment_id } = data;

    const options = {
      key: razorpay_key_id,
      amount,
      currency: "INR",
      name: "Hashtag",
      description: orderParams.description || `Registration - ${orderParams.plan_name}`,
      order_id,
      prefill: {
        name: orderParams.student_name,
        contact: orderParams.student_phone,
      },
      notes: {
        batches: orderParams.batch_names,
        plan: orderParams.plan_name,
      },
      handler: async function (response: any) {
        try {
          // confirm-razorpay-payment and the webhook share one claim-based completion, so a
          // successful confirm means the enrollment is done. The old pending_enrollments poll
          // used the anon key, which can no longer read that table.
          if (!payment_id || !response?.razorpay_payment_id || !response?.razorpay_signature) {
            throw new Error("Payment was received, but confirmation details are missing. Please refresh in a minute.");
          }
          await confirmRazorpayPayment({
            paymentId: Number(payment_id),
            orderId: order_id,
            gatewayPaymentId: response.razorpay_payment_id,
            gatewaySignature: response.razorpay_signature,
          });
          await onSuccess({
            paymentId: payment_id,
            orderId: order_id,
            gatewayPaymentId: response?.razorpay_payment_id,
            gatewaySignature: response?.razorpay_signature,
          });
        } catch (e: any) {
          onFailure(e.message || "Payment confirmation is pending");
        }
      },
      modal: {
        ondismiss: function () {
          onFailure("Payment cancelled");
        },
      },
      theme: {
        color: "#6366f1",
      },
    };

    const rzp = new window.Razorpay(options);
    rzp.on("payment.failed", function (response: any) {
      onFailure(response.error?.description || "Payment failed");
    });
    rzp.open();
  } catch (e: any) {
    onFailure(e.message);
  }
}
