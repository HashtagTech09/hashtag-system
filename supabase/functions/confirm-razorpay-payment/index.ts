import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { timingSafeEqual } from "../_shared/otp.ts";
import { applyDropInAdjustment, completeRazorpayPayment, ensureDropInBooked } from "../_shared/razorpayCompletion.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getRequiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function getRazorpayCredentials(account: string | null): { keyId: string; keySecret: string } {
  if (account === "test") {
    return {
      keyId: getRequiredEnv("RZP_TEST_KEY_ID"),
      keySecret: getRequiredEnv("RZP_TEST_KEY_SECRET"),
    };
  }
  if (account === "pride") {
    return {
      keyId: getRequiredEnv("RZP_PRIDE_KEY_ID"),
      keySecret: getRequiredEnv("RZP_PRIDE_KEY_SECRET"),
    };
  }
  return {
    keyId: getRequiredEnv("RZP_PRUDENT_KEY_ID"),
    keySecret: getRequiredEnv("RZP_PRUDENT_KEY_SECRET"),
  };
}

async function hmacSha256Hex(message: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyCheckoutSignature(orderId: string, paymentId: string, signature: string, secret: string): Promise<boolean> {
  const expected = await hmacSha256Hex(`${orderId}|${paymentId}`, secret);
  return timingSafeEqual(expected, signature);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { payment_id, razorpay_order_id, razorpay_payment_id, razorpay_signature } = await req.json().catch(() => ({}));
    if (!payment_id || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return json({ success: false, error: "Missing Razorpay confirmation fields" }, 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !supabaseKey) return json({ success: false, error: "Supabase service credentials are not configured" }, 500);

    const supabase = createClient(supabaseUrl, supabaseKey);
    const { data: payment, error: paymentErr } = await supabase
      .from("payments")
      .select("*")
      .eq("id", payment_id)
      .single();
    if (paymentErr || !payment) return json({ success: false, error: "Payment record not found" }, 404);

    if (payment.gateway_order_id !== razorpay_order_id) {
      return json({ success: false, error: "Razorpay order does not match this payment" }, 403);
    }

    if (payment.status === "success" && payment.gateway_payment_id === razorpay_payment_id) {
      const { data: pending } = await supabase
        .from("pending_enrollments")
        .select("status, enrollment_data")
        .eq("payment_id", payment.id)
        .maybeSingle();
      if (!pending || pending.status === "completed") {
        if (pending?.enrollment_data) {
          await ensureDropInBooked(supabase, payment, pending.enrollment_data);
          await applyDropInAdjustment(supabase, payment, pending.enrollment_data);
        }
        return json({ success: true, payment_id: payment.id, already_completed: true, repaired_side_effects: Boolean(pending?.enrollment_data) });
      }
    }

    const { keyId, keySecret } = getRazorpayCredentials(payment.rzp_account);
    const signatureValid = await verifyCheckoutSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, keySecret);
    if (!signatureValid) return json({ success: false, error: "Invalid Razorpay checkout signature" }, 401);

    const rzpRes = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
      headers: {
        Authorization: "Basic " + btoa(`${keyId}:${keySecret}`),
      },
    });

    if (!rzpRes.ok) {
      const text = await rzpRes.text();
      return json({ success: false, error: `Could not verify Razorpay payment: ${text}` }, 502);
    }

    const rzpPayment = await rzpRes.json();
    if (rzpPayment.order_id !== razorpay_order_id) {
      return json({ success: false, error: "Razorpay payment belongs to a different order" }, 403);
    }

    if (rzpPayment.status !== "captured" && rzpPayment.captured !== true) {
      return json({ success: false, pending: true, error: `Razorpay status is ${rzpPayment.status || "not captured"}` });
    }

    const result: any = await completeRazorpayPayment(supabase, payment, rzpPayment);
    if (result.amount_mismatch) {
      return json({ success: false, error: "Payment amount does not match the fee. The studio will review it." }, 409);
    }
    if (result.pending) {
      return json({ success: false, pending: true, error: result.error || "Payment confirmation is still processing" });
    }
    return json({ success: true, payment_id: payment.id, ...result });
  } catch (err: any) {
    return json({ success: false, error: err.message || "Could not confirm Razorpay payment" }, 500);
  }
});
