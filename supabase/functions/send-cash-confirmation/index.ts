import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authorizeStudentAccess } from "../_shared/access.ts";
import { priceOrderFromDb } from "../_shared/orderPricing.ts";
import { createCashRequest } from "../_shared/cashRequest.ts";

// Creates a cash approval request and emails the studio (Phase 0).
// The browser sends only: student_id, batch_ids, enrollment_data, final_amount, item_label,
// date and parent_token. Recipients, amount, link and email text all come from the server.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

let CACHED_ORG_ID: number | null = null;
async function getDefaultOrgId(supabase: any): Promise<number> {
  if (CACHED_ORG_ID !== null) return CACHED_ORG_ID;
  const { data } = await supabase.from("system_settings").select("value").eq("key", "default_organization_id").limit(1).maybeSingle();
  CACHED_ORG_ID = Number(data?.value ?? 1);
  return CACHED_ORG_ID;
}

function siteUrl(): string {
  // Never taken from the request: the link in the email must point at the studio app.
  return (Deno.env.get("PUBLIC_SITE_URL") || Deno.env.get("SITE_URL") || "https://hashtag-system.vercel.app").replace(/\/$/, "");
}

async function sendViaResend(to: string[], subject: string, html: string): Promise<{ ok: boolean; error?: string }> {
  const resendKey = Deno.env.get("RESEND_API_KEY");
  if (!resendKey) return { ok: false, error: "RESEND_API_KEY not configured" };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "Hashtag <receipts@hashtagdance.in>", to, subject, html }),
  });
  const body = await res.text();
  return res.ok ? { ok: true } : { ok: false, error: body };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));
    if (body?.recipients || body?.confirmation_url) {
      return json({ success: false, error: "This app version is out of date. Please refresh the page." }, 400);
    }

    const env = (n: string) => Deno.env.get(n);
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const orgId = await getDefaultOrgId(supabase);
    const { data: testSetting } = await supabase
      .from("system_settings").select("value").eq("organization_id", orgId).eq("key", "test_mode").maybeSingle();

    const result = await createCashRequest(
      {
        supabase,
        orgId,
        testMode: testSetting?.value === "true",
        siteUrl: siteUrl(),
        authorize: (studentId) => authorizeStudentAccess(supabase, req, body?.parent_token, studentId, env),
        price: (p) => priceOrderFromDb(supabase, p),
        sendEmail: sendViaResend,
      },
      body || {},
    );
    return json(result.body, result.status);
  } catch (err) {
    return json({ success: false, error: (err as Error).message }, 500);
  }
});
