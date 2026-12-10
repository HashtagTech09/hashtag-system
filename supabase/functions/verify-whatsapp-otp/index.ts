import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifyOtpAndIssueSession } from "../_shared/otpStore.ts";
import { lookupAccountByPhone } from "../_shared/parentLookup.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const { phone, otp } = await req.json();
    if (!phone || !otp) return json({ error: "phone and otp required" }, 400);

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const verified = await verifyOtpAndIssueSession(supabase, phone, otp, (n) => Deno.env.get(n));
    if (!verified.success) return json({ success: false, error: verified.error });

    // The account lookup used to run in the browser with the anon key. It now runs here,
    // after the OTP is verified, for this phone only.
    const { data: orgSetting } = await supabase
      .from("system_settings").select("value").eq("key", "default_organization_id").limit(1).maybeSingle();
    const account = await lookupAccountByPhone(supabase, Number(orgSetting?.value ?? 1), verified.phone);

    return json({ success: true, phone: verified.phone, parent_token: verified.parent_token, account });
  } catch (err) {
    return json({ error: (err as Error).message }, 500);
  }
});
