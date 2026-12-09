import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { issueOtp } from "../_shared/otpStore.ts";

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

async function sendViaInterakt(phone10: string, otp: string): Promise<{ ok: boolean; error?: string }> {
  const interaktKey = Deno.env.get("INTERAKT_API_KEY");
  if (!interaktKey) return { ok: false, error: "INTERAKT_API_KEY not configured" };
  const res = await fetch("https://api.interakt.ai/v1/public/message/", {
    method: "POST",
    headers: { Authorization: `Basic ${interaktKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      countryCode: "+91",
      phoneNumber: phone10,
      callbackData: "otp",
      type: "Template",
      template: { name: "login_otp", languageCode: "en", bodyValues: [otp] },
    }),
  });
  const body = await res.text();
  return res.ok ? { ok: true } : { ok: false, error: body };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const { phone } = await req.json();
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const orgId = await getDefaultOrgId(supabase);
    const { data: testSetting } = await supabase
      .from("system_settings").select("value").eq("organization_id", orgId).eq("key", "test_mode").maybeSingle();

    // OTP is stored hashed. It is echoed back only in test mode AND only for phones on
    // the OTP_TEST_PHONES allow-list; every other phone gets a real WhatsApp message.
    const result = await issueOtp(supabase, phone, {
      orgId,
      testMode: testSetting?.value === "true",
      env: (n) => Deno.env.get(n),
      send: sendViaInterakt,
    });
    if (!result.success) return json({ success: false, error: result.error }, result.status ?? 200);
    return json(result);
  } catch (err) {
    return json({ error: (err as Error).message }, 500);
  }
});
