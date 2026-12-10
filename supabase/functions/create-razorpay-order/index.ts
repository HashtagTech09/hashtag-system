import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authorizeStudentAccess } from "../_shared/access.ts";
import { priceOrderFromDb } from "../_shared/orderPricing.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const PRIDE_STUDIOS = ["NDA", "RMG", "IPM", "SD", "GGN"];
const PRUDENT_STUDIOS = ["ED", "RG", "PP", "AV", "DWK"];

let CACHED_ORG_ID: number | null = null;
async function getDefaultOrgId(supabase: any): Promise<number> {
  if (CACHED_ORG_ID !== null) return CACHED_ORG_ID;
  const { data } = await supabase.from("system_settings").select("value").eq("key", "default_organization_id").limit(1).maybeSingle();
  CACHED_ORG_ID = Number(data?.value ?? 1);
  return CACHED_ORG_ID;
}

async function getIsTestMode(supabase: any, organizationId: number): Promise<boolean> {
  const { data } = await supabase
    .from("system_settings")
    .select("value")
    .eq("organization_id", organizationId)
    .eq("key", "test_mode")
    .maybeSingle();
  return data?.value === "true";
}

function getAccount(studioCode: string): "pride" | "prudent" | null {
  const code = studioCode?.toUpperCase();
  if (PRIDE_STUDIOS.includes(code)) return "pride";
  if (PRUDENT_STUDIOS.includes(code)) return "prudent";
  return null;
}

function getRequiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function normalizeBusinessDate(value?: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

function getEnrollmentBusinessDate(data: any): string | null {
  return normalizeBusinessDate(data?.business_date)
    || normalizeBusinessDate(data?.date)
    || normalizeBusinessDate(data?.registration_date)
    || normalizeBusinessDate(data?.drop_in?.business_date)
    || normalizeBusinessDate(data?.drop_in?.date);
}

const normalize = (value?: string | null) => (value || "").trim().toLowerCase();

function isOpenEntryLevel(level?: string | null) {
  const normalized = normalize(level);
  return !normalized || normalized === "kids" || normalized === "level 1" || normalized === "kids level 1";
}

function promotionUnlocksBatch(batch: any, promotion: any) {
  if (promotion.status !== "approved") return false;
  if (promotion.target_batch_id && promotion.target_batch_id === batch.id) return true;
  return normalize(promotion.style_base) === normalize(batch.style_base)
    && normalize(promotion.to_level) === normalize(batch.level);
}

async function assertPromotionAccess(supabase: any, studentId: number, batchIds: number[]) {
  const { data: batches, error: batchErr } = await supabase
    .from("batches")
    .select("id, name, style_base, level, promotion_required")
    .in("id", batchIds);
  if (batchErr) throw batchErr;

  const locked = (batches || []).filter((batch: any) => Boolean(batch.promotion_required) || !isOpenEntryLevel(batch.level));
  if (locked.length === 0) return;

  const [{ data: promotions }, { data: enrollments }] = await Promise.all([
    supabase
      .from("student_promotions")
      .select("style_base, to_level, target_batch_id, status")
      .eq("student_id", studentId)
      .eq("status", "approved"),
    supabase
      .from("enrollments")
      .select("batch_id, batches(style_base, level)")
      .eq("student_id", studentId),
  ]);

  const hasExistingAccess = (batch: any) => (enrollments || []).some((enrollment: any) => (
    enrollment.batch_id === batch.id
    || (normalize(enrollment.batches?.style_base) === normalize(batch.style_base)
      && normalize(enrollment.batches?.level) === normalize(batch.level))
  ));

  const unauthorized = locked.filter((batch: any) => (
    !hasExistingAccess(batch)
    && !(promotions || []).some((promotion: any) => promotionUnlocksBatch(batch, promotion))
  ));

  if (unauthorized.length > 0) {
    throw new Error(`Promotion approval is required for: ${unauthorized.map((batch: any) => batch.name).join(", ")}`);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const body = await req.json();
    const {
      student_id,
      organization_id,
      batch_ids,
      amount,
      gst,
      final_amount,
      enrollment_data,
      student_name,
      student_phone,
      batch_names,
      plan_name,
      date,
      parent_token,
    } = body;
    const orderType = enrollment_data?.drop_in ? "drop_in" : "registration";

    if (!student_id || !batch_ids?.length || !final_amount || !enrollment_data) {
      return new Response(JSON.stringify({ error: "Missing required fields" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);
    // Gap 3: only a verified parent (OTP session for this student's phone) or signed-in staff
    // may create an order for a student.
    const access = await authorizeStudentAccess(supabase, req, parent_token, Number(student_id), (n) => Deno.env.get(n));
    if (!access.ok) {
      return new Response(JSON.stringify({ error: access.error }), {
        status: access.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const orgId = await getDefaultOrgId(supabase);
    const isTestMode = await getIsTestMode(supabase, orgId);
    const businessDate = normalizeBusinessDate(date) || getEnrollmentBusinessDate(enrollment_data);
    await assertPromotionAccess(supabase, Number(student_id), batch_ids.map(Number));

    // Gap 2: the server prices the order from database facts. The browser's figure is only
    // accepted when it is at least the server price; the server price is stored and later
    // compared with what Razorpay actually captured.
    const priced = await priceOrderFromDb(supabase, {
      studentId: Number(student_id),
      orgId,
      batchIds: batch_ids.map(Number),
      enrollmentData: enrollment_data,
      clientDate: businessDate,
      testMode: isTestMode,
    });
    if (!priced.ok) {
      return new Response(JSON.stringify({ error: priced.error }), {
        status: priced.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const clientTotal = Math.round(Number(final_amount) || 0);
    if (clientTotal < priced.total) {
      return new Response(JSON.stringify({
        error: `The fee is Rs ${priced.total}. Please refresh the page and try again.`,
        expected_amount: priced.total,
      }), { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    const chargeTotal = clientTotal;

    // Look up studio code from first batch
    const { data: batch } = await supabase
      .from("batches")
      .select("studio_id, studios(code)")
      .eq("id", batch_ids[0])
      .single();

    const studioCode = (batch as any)?.studios?.code || "";
    const account = getAccount(studioCode);

    if (!account) {
      return new Response(JSON.stringify({ error: `Unknown studio code: ${studioCode}` }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const keyId = isTestMode
      ? getRequiredEnv("RZP_TEST_KEY_ID")
      : account === "pride"
        ? getRequiredEnv("RZP_PRIDE_KEY_ID")
        : getRequiredEnv("RZP_PRUDENT_KEY_ID");
    const keySecret = isTestMode
      ? getRequiredEnv("RZP_TEST_KEY_SECRET")
      : account === "pride"
        ? getRequiredEnv("RZP_PRIDE_KEY_SECRET")
        : getRequiredEnv("RZP_PRUDENT_KEY_SECRET");

    // Create pending payment
    const { data: payment, error: payErr } = await supabase.from("payments").insert({
      organization_id: orgId,
      student_id: Number(student_id),
      amount: chargeTotal === priced.total ? priced.subtotal : (Number(amount) || priced.subtotal),
      gst: chargeTotal === priced.total ? priced.gst : (Number(gst) || priced.gst),
      final_amount: chargeTotal,
      expected_amount: priced.total,
      payment_mode: "razorpay",
      status: "pending",
      rzp_account: isTestMode ? "test" : account,
      ...(businessDate ? { business_date: businessDate } : {}),
    }).select().single();

    if (payErr) throw payErr;

    // Create pending enrollment
    const { error: pendErr } = await supabase.from("pending_enrollments").insert({
      payment_id: payment.id,
      enrollment_data: priced.enrollmentData,
      status: "pending",
    });
    if (pendErr) throw pendErr;

    // Create Razorpay order
    const amountPaise = Math.round(chargeTotal * 100);
    const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + btoa(`${keyId}:${keySecret}`),
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: "INR",
        receipt: `pay_${payment.id}`,
        notes: {
          order_type: orderType,
          student_name: student_name || "",
          student_phone: student_phone || "",
          batches: batch_names || "",
          plan: plan_name || "",
          payment_id: String(payment.id),
        },
      }),
    });

    if (!rzpRes.ok) {
      const errText = await rzpRes.text();
      throw new Error(`Razorpay API error: ${errText}`);
    }

    const order = await rzpRes.json();

    // Update payment with order ID
    await supabase.from("payments").update({
      gateway_order_id: order.id,
    }).eq("id", payment.id);

    return new Response(JSON.stringify({
      order_id: order.id,
      razorpay_key_id: keyId,
      payment_id: payment.id,
      amount: amountPaise,
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
