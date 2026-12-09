// Parent session token: proof that the caller verified a WhatsApp OTP for a phone.
// Issued by verify-whatsapp-otp (and registration-api verify-otp); required by
// create-razorpay-order, complete-account-setup, send-cash-confirmation and registration-api for parent calls.
// Format: base64url(JSON payload) + "." + hex HMAC-SHA256(secret, payloadPart).

import { hmacSha256Hex, normalizePhone10, timingSafeEqual } from "./otp.ts";

export const PARENT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

export type ParentSession = { phone: string; exp: number; v: 1 };

function b64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(part: string): string {
  const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export async function signParentSession(phone: string, secret: string, now = Date.now(), ttlMs = PARENT_SESSION_TTL_MS): Promise<string> {
  const phone10 = normalizePhone10(phone);
  if (phone10.length !== 10) throw new Error("Valid phone required for a parent session");
  if (!secret) throw new Error("Parent session secret is not configured");
  const payload: ParentSession = { phone: phone10, exp: now + ttlMs, v: 1 };
  const part = b64urlEncode(JSON.stringify(payload));
  const sig = await hmacSha256Hex(secret, part);
  return `${part}.${sig}`;
}

export async function verifyParentSession(token: unknown, secret: string, now = Date.now()): Promise<ParentSession | null> {
  if (typeof token !== "string" || !secret) return null;
  const [part, sig, extra] = token.split(".");
  if (!part || !sig || extra !== undefined) return null;
  const expected = await hmacSha256Hex(secret, part);
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const payload = JSON.parse(b64urlDecode(part)) as ParentSession;
    if (payload.v !== 1 || typeof payload.exp !== "number" || payload.exp < now) return null;
    if (normalizePhone10(payload.phone).length !== 10) return null;
    return { phone: normalizePhone10(payload.phone), exp: payload.exp, v: 1 };
  } catch {
    return null;
  }
}

export async function getParentSessionSecret(env: (name: string) => string | undefined): Promise<string> {
  const explicit = env("PARENT_SESSION_SECRET");
  if (explicit) return explicit;
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceKey) throw new Error("PARENT_SESSION_SECRET or SUPABASE_SERVICE_ROLE_KEY must be set");
  return hmacSha256Hex(serviceKey, "hashtag-parent-session-v1");
}

/** True when a user/student row's phone (last 10 digits) equals the session phone. */
export function phoneOwns(sessionPhone: string, ...phones: Array<string | null | undefined>): boolean {
  const target = normalizePhone10(sessionPhone);
  return target.length === 10 && phones.some((p) => normalizePhone10(p) === target);
}
