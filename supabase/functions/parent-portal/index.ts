// Parent portal: the only way /register reads or writes family data. See _shared/parentPortal.ts.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { handlePortal } from "../_shared/parentPortal.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "JSON body required" }, 400);
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const result = await handlePortal(supabase, req, body, (n) => Deno.env.get(n));
    return json(result.body, result.status);
  } catch (err) {
    console.error("parent-portal failed", err);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});
