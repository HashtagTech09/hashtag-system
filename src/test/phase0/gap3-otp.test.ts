// Phase 0 gap 3: OTP stored in plain text, echoed in test mode, enrollment without a verified OTP.
import { describe, expect, it, vi } from "vitest";
import { checkOtp, hashOtp, MAX_OTP_ATTEMPTS, mayRevealTestOtp, parseTestPhones } from "../../../supabase/functions/_shared/otp.ts";
import { issueOtp, verifyOtpAndIssueSession } from "../../../supabase/functions/_shared/otpStore.ts";
import { getParentSessionSecret, signParentSession, verifyParentSession } from "../../../supabase/functions/_shared/parentSession.ts";
import { FakeSupabase } from "./fakeSupabase";

const PHONE = "9876543210";
const TEST_PHONE = "9999900000";
const envMap: Record<string, string> = { SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests", OTP_TEST_PHONES: `+91 ${TEST_PHONE}` };
const env = (n: string) => envMap[n];

async function issue(db: FakeSupabase, phone: string, testMode: boolean) {
  const sent: Array<{ phone: string; otp: string }> = [];
  const result = await issueOtp(db, phone, {
    orgId: 1,
    testMode,
    env,
    send: async (p, otp) => {
      sent.push({ phone: p, otp });
      return { ok: true };
    },
  });
  return { result, sent };
}

describe("gap 3: OTP storage and delivery", () => {
  it("stores only a hash, never the code", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const { result, sent } = await issue(db, `+91 ${PHONE}`, false);
    expect(result).toEqual({ success: true });
    const [row] = db.rows("whatsapp_otp");
    expect(row.phone).toBe(PHONE);
    expect(row.otp).toBeNull();
    expect(row.otp_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.otp_hash).not.toContain(sent[0].otp);
    expect(JSON.stringify(db.rows("notification_log"))).not.toContain(sent[0].otp);
  });

  it("test mode does not echo the code for a phone that is not on the test list", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const { result, sent } = await issue(db, PHONE, true);
    expect(result).toEqual({ success: true });
    expect((result as any).test_otp).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("test mode echoes the code only for an allow-listed test phone, and sends nothing", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const { result, sent } = await issue(db, TEST_PHONE, true);
    expect(result).toMatchObject({ success: true, test_mode: true });
    expect((result as any).test_otp).toMatch(/^\d{6}$/);
    expect(sent).toHaveLength(0);
    expect(db.rows("notification_log")[0].payload).toEqual({ otp: "***" });
  });

  it("allow-list needs test mode as well", () => {
    const list = parseTestPhones(`${TEST_PHONE}, 12`);
    expect(list.has(TEST_PHONE)).toBe(true);
    expect(list.size).toBe(1);
    expect(mayRevealTestOtp(false, TEST_PHONE, list)).toBe(false);
    expect(mayRevealTestOtp(true, PHONE, list)).toBe(false);
  });

  it("rejects a bad phone without writing anything", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [] });
    const { result } = await issue(db, "12345", false);
    expect(result).toMatchObject({ success: false, status: 400 });
    expect(db.rows("whatsapp_otp")).toHaveLength(0);
  });

  it("reports a WhatsApp failure without revealing the code", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const result = await issueOtp(db, PHONE, { orgId: 1, testMode: false, env, send: async () => ({ ok: false, error: "403" }) });
    expect(result).toEqual({ success: false, error: "Failed to send WhatsApp OTP" });
    expect(db.rows("notification_log")[0].status).toBe("failed");
  });
});

describe("gap 3: OTP verification and parent session", () => {
  async function issuedCode(db: FakeSupabase) {
    const { sent } = await issue(db, PHONE, false);
    return sent[0].otp;
  }

  it("a correct code returns a parent token for that phone and burns the code", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const code = await issuedCode(db);
    const ok = await verifyOtpAndIssueSession(db, PHONE, code, env);
    expect(ok.success).toBe(true);
    if (!ok.success) return;
    const session = await verifyParentSession(ok.parent_token, await getParentSessionSecret(env));
    expect(session?.phone).toBe(PHONE);

    const again = await verifyOtpAndIssueSession(db, PHONE, code, env);
    expect(again).toEqual({ success: false, error: "Invalid OTP" });
  });

  it("a wrong code counts an attempt; the code locks after the limit", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const code = await issuedCode(db);
    const wrong = code === "111111" ? "222222" : "111111";
    for (let i = 0; i < MAX_OTP_ATTEMPTS; i++) {
      expect(await verifyOtpAndIssueSession(db, PHONE, wrong, env)).toEqual({ success: false, error: "Invalid OTP" });
    }
    expect(db.rows("whatsapp_otp")[0].attempts).toBe(MAX_OTP_ATTEMPTS);
    const locked = await verifyOtpAndIssueSession(db, PHONE, code, env);
    expect(locked).toEqual({ success: false, error: "Too many wrong attempts. Request a new OTP." });
  });

  it("an expired code is refused", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const code = await issuedCode(db);
    db.rows("whatsapp_otp")[0].expires_at = new Date(Date.now() - 1000).toISOString();
    expect(await verifyOtpAndIssueSession(db, PHONE, code, env)).toEqual({ success: false, error: "OTP expired" });
  });

  it("a code for another phone does not verify", async () => {
    const db = new FakeSupabase({ whatsapp_otp: [], notification_log: [] });
    const code = await issuedCode(db);
    expect(await verifyOtpAndIssueSession(db, "9000000001", code, env)).toEqual({ success: false, error: "Invalid OTP" });
  });

  it("legacy plain rows written before the migration still verify until they expire", async () => {
    const result = await checkOtp(
      [{ id: 7, phone: PHONE, otp: "123456", otp_hash: null, expires_at: new Date(Date.now() + 60000).toISOString(), verified: false }],
      PHONE,
      "123456",
      "pepper",
    );
    expect(result).toEqual({ ok: true, rowId: 7 });
  });

  it("hash depends on phone and code", async () => {
    const a = await hashOtp(PHONE, "123456", "p");
    expect(a).toBe(await hashOtp(`+91${PHONE}`, "123456", "p"));
    expect(a).not.toBe(await hashOtp("9000000001", "123456", "p"));
    expect(a).not.toBe(await hashOtp(PHONE, "123457", "p"));
    await expect(hashOtp(PHONE, "123456", "")).rejects.toThrow();
  });

  it("parent tokens cannot be forged, moved to another phone, or used after expiry", async () => {
    const secret = await getParentSessionSecret(env);
    const token = await signParentSession(PHONE, secret);
    expect((await verifyParentSession(token, secret))?.phone).toBe(PHONE);
    expect(await verifyParentSession(token, "other-secret")).toBeNull();

    const [part, sig] = token.split(".");
    const forgedPayload = btoa(JSON.stringify({ phone: "9000000001", exp: Date.now() + 60000, v: 1 })).replace(/=+$/, "");
    expect(await verifyParentSession(`${forgedPayload}.${sig}`, secret)).toBeNull();
    expect(await verifyParentSession(`${part}.${sig}.x`, secret)).toBeNull();

    const old = await signParentSession(PHONE, secret, Date.now() - 3 * 60 * 60 * 1000);
    expect(await verifyParentSession(old, secret)).toBeNull();
  });

  it("explicit secrets win over the service-key fallback", async () => {
    const withExplicit = (n: string) => (n === "PARENT_SESSION_SECRET" ? "explicit" : env(n));
    expect(await getParentSessionSecret(withExplicit)).toBe("explicit");
    const none = vi.fn(() => undefined);
    await expect(getParentSessionSecret(none)).rejects.toThrow();
  });
});
