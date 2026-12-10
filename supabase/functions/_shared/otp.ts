// OTP helpers shared by send-whatsapp-otp, verify-whatsapp-otp and registration-api.
// Pure Web Crypto, no remote imports, so it runs under `deno test` and in edge functions.
//
// Security rules (Phase 0, gap 3):
// - OTPs are never stored in plain text. `whatsapp_otp.otp_hash` holds
//   HMAC-SHA256(pepper, "<phone10>:<otp>"); the legacy `otp` column is left null.
// - An OTP is returned in the HTTP response only when test mode is on AND the phone is
//   on the OTP_TEST_PHONES allow-list. Everyone else gets a real WhatsApp message.
// - A code locks after MAX_OTP_ATTEMPTS wrong tries.

export const OTP_TTL_MS = 5 * 60 * 1000;
export const MAX_OTP_ATTEMPTS = 5;

const encoder = new TextEncoder();

export function normalizePhone10(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function generateOtp(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100000 + (buf[0] % 900000));
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export async function hashOtp(phone: string, otp: string, pepper: string): Promise<string> {
  if (!pepper) throw new Error("OTP pepper is not configured");
  return hmacSha256Hex(pepper, `${normalizePhone10(phone)}:${String(otp).trim()}`);
}

/** Phones (last 10 digits) that may receive the OTP in the response while test mode is on. */
export function parseTestPhones(raw: string | null | undefined): Set<string> {
  return new Set(
    String(raw || "")
      .split(/[,\s]+/)
      .map((p) => normalizePhone10(p))
      .filter((p) => p.length === 10),
  );
}

export function mayRevealTestOtp(testMode: boolean, phone: string, testPhones: Set<string>): boolean {
  return testMode === true && testPhones.has(normalizePhone10(phone));
}

export type OtpRow = {
  id: number;
  phone: string;
  otp?: string | null;
  otp_hash?: string | null;
  expires_at: string;
  verified: boolean;
  attempts?: number | null;
};

export type OtpCheck =
  | { ok: true; rowId: number }
  | { ok: false; reason: "missing" | "expired" | "locked" | "mismatch"; rowId?: number };

/**
 * Decide whether `otp` matches the latest unverified row for a phone.
 * `rows` must be the phone's unverified rows, newest first.
 * Legacy rows written before the hash migration (otp_hash null) are compared on `otp`.
 */
export async function checkOtp(rows: OtpRow[], phone: string, otp: string, pepper: string, now = new Date()): Promise<OtpCheck> {
  const row = rows[0];
  if (!row) return { ok: false, reason: "missing" };
  if (new Date(row.expires_at).getTime() < now.getTime()) return { ok: false, reason: "expired", rowId: row.id };
  if ((row.attempts ?? 0) >= MAX_OTP_ATTEMPTS) return { ok: false, reason: "locked", rowId: row.id };
  const candidate = String(otp || "").trim();
  if (!/^\d{6}$/.test(candidate)) return { ok: false, reason: "mismatch", rowId: row.id };
  let match = false;
  if (row.otp_hash) {
    match = timingSafeEqual(row.otp_hash, await hashOtp(phone, candidate, pepper));
  } else if (row.otp) {
    match = timingSafeEqual(String(row.otp), candidate);
  }
  return match ? { ok: true, rowId: row.id } : { ok: false, reason: "mismatch", rowId: row.id };
}

export function otpErrorMessage(reason: string): string {
  if (reason === "expired") return "OTP expired";
  if (reason === "locked") return "Too many wrong attempts. Request a new OTP.";
  return "Invalid OTP";
}

/** Server secret used to hash OTPs. Falls back to a value derived from the service role key. */
export async function getOtpPepper(env: (name: string) => string | undefined): Promise<string> {
  const explicit = env("OTP_HASH_PEPPER");
  if (explicit) return explicit;
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceKey) throw new Error("OTP_HASH_PEPPER or SUPABASE_SERVICE_ROLE_KEY must be set");
  return hmacSha256Hex(serviceKey, "hashtag-otp-pepper-v1");
}
