import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { timingSafeEqual } from "../_shared/otp.ts";
import { completeRazorpayPayment } from "../_shared/razorpayCompletion.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

async function verifySignature(body: string, signature: string, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(expected, signature);
}

function getWebhookSecret(account: string | null): string {
  const envName = account === "test"
    ? "RZP_TEST_WEBHOOK_SECRET"
    : account === "pride"
      ? "RZP_PRIDE_WEBHOOK_SECRET"
      : "RZP_PRUDENT_WEBHOOK_SECRET";
  const secret = Deno.env.get(envName);
  if (!secret) throw new Error(`${envName} is not configured`);
  return secret;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-razorpay-signature") || "";
    const event = JSON.parse(rawBody);

    if (event.event !== "payment.captured") {
      return new Response(JSON.stringify({ status: "ignored" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const rzpPayment = event.payload?.payment?.entity;
    if (!rzpPayment) {
      return new Response(JSON.stringify({ error: "No payment entity" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const orderId = rzpPayment.order_id;

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    // Find payment by order ID
    const { data: payment, error: findErr } = await supabase
      .from("payments")
      .select("*")
      .eq("gateway_order_id", orderId)
      .single();

    if (findErr || !payment) {
      return new Response(JSON.stringify({ error: "Payment not found for order: " + orderId }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Verify signature with correct account secret
    const webhookSecret = getWebhookSecret(payment.rzp_account);

    const valid = await verifySignature(rawBody, signature, webhookSecret);
    if (!valid) {
      return new Response(JSON.stringify({ error: "Invalid signature" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Same claim-based completion as confirm-razorpay-payment, so the two can never both
    // insert enrollments for one payment (Phase 0, gap 6).
    const result: any = await completeRazorpayPayment(supabase, payment, rzpPayment);
    if (result.amount_mismatch) {
      // 200 so Razorpay does not retry forever; the row is held as review_amount_mismatch.
      return new Response(JSON.stringify({ status: "held", reason: result.error }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (result.pending) {
      // The confirm step holds the claim. 409 makes Razorpay retry later.
      return new Response(JSON.stringify({ status: "processing" }), {
        status: 409,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ status: "ok", ...result }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
