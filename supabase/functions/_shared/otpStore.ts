// DB side of the OTP flow. The Supabase client is passed in (service role) so this file
// has no remote imports and can be unit-tested with a fake client.

import {
  checkOtp,
  generateOtp,
  getOtpPepper,
  hashOtp,
  mayRevealTestOtp,
  normalizePhone10,
  OTP_TTL_MS,
  otpErrorMessage,
  parseTestPhones,
  type OtpRow,
} from "./otp.ts";
import { getParentSessionSecret, signParentSession } from "./parentSession.ts";

type Env = (name: string) => string | undefined;

export type IssueResult =
  | { success: true; test_mode?: true; test_otp?: string }
  | { success: false; error: string; status?: number };

/**
 * Create a hashed OTP row and deliver it. `send` delivers via WhatsApp and returns ok/error text.
 */
export async function issueOtp(
  supabase: any,
  rawPhone: string,
  opts: { orgId: number; testMode: boolean; env: Env; send: (phone10: string, otp: string) => Promise<{ ok: boolean; error?: string }> },
): Promise<IssueResult> {
  const phone = normalizePhone10(rawPhone);
  if (phone.length !== 10) return { success: false, error: "Valid phone required", status: 400 };

  const otp = generateOtp();
  const pepper = await getOtpPepper(opts.env);
  const otpHash = await hashOtp(phone, otp, pepper);
  const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();

  const { error: insertErr } = await supabase
    .from("whatsapp_otp")
    .insert({ phone, otp: null, otp_hash: otpHash, expires_at: expiresAt, attempts: 0 });
  if (insertErr) return { success: false, error: insertErr.message, status: 500 };

  const testPhones = parseTestPhones(opts.env("OTP_TEST_PHONES"));
  if (mayRevealTestOtp(opts.testMode, phone, testPhones)) {
    await supabase.from("notification_log").insert({
      organization_id: opts.orgId,
      channel: "whatsapp",
      recipient: phone,
      template_name: "otp",
      payload: { otp: "***" },
      status: "test_logged",
    });
    return { success: true, test_mode: true, test_otp: otp };
  }

  const sent = await opts.send(phone, otp);
  await supabase.from("notification_log").insert({
    organization_id: opts.orgId,
    channel: "whatsapp",
    recipient: phone,
    template_name: "otp",
    payload: { otp: "***" },
    status: sent.ok ? "sent" : "failed",
    error_message: sent.ok ? null : sent.error || null,
  });
  if (!sent.ok) return { success: false, error: "Failed to send WhatsApp OTP" };
  return { success: true };
}

export type VerifyResult =
  | { success: true; phone: string; parent_token: string }
  | { success: false; error: string };

/** Check an OTP, burn it on success, count failed attempts, and mint a parent session token. */
export async function verifyOtpAndIssueSession(supabase: any, rawPhone: string, otp: string, env: Env): Promise<VerifyResult> {
  const phone = normalizePhone10(rawPhone);
  if (phone.length !== 10 || !otp) return { success: false, error: "phone and otp required" };

  const { data: rows, error } = await supabase
    .from("whatsapp_otp")
    .select("id, phone, otp, otp_hash, expires_at, verified, attempts")
    .eq("phone", phone)
    .eq("verified", false)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) return { success: false, error: error.message };

  const pepper = await getOtpPepper(env);
  const result = await checkOtp((rows || []) as OtpRow[], phone, otp, pepper);
  if (result.ok === false) {
    if (result.reason === "mismatch" && result.rowId) {
      const current = (rows || [])[0]?.attempts ?? 0;
      await supabase.from("whatsapp_otp").update({ attempts: current + 1 }).eq("id", result.rowId);
    }
    return { success: false, error: otpErrorMessage(result.reason) };
  }

  // Burn the code: only one verify can flip verified=false -> true.
  const { data: burned, error: burnErr } = await supabase
    .from("whatsapp_otp")
    .update({ verified: true, otp: null })
    .eq("id", result.rowId)
    .eq("verified", false)
    .select("id");
  if (burnErr) return { success: false, error: burnErr.message };
  if (!burned || burned.length === 0) return { success: false, error: "Invalid OTP" };

  const secret = await getParentSessionSecret(env);
  return { success: true, phone, parent_token: await signParentSession(phone, secret) };
}
