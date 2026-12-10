// Holds the parent session token that verify-whatsapp-otp returns after a correct OTP.
// Edge functions that act for a student (create-razorpay-order, complete-account-setup,
// send-cash-confirmation) need it for parent callers. Staff calls use their login instead.
// Kept in sessionStorage: it dies with the tab and expires on the server after 2 hours.

const KEY = "hashtag.parent_session";

type Stored = { token: string; phone: string };

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function setParentSession(token: string, phone: string) {
  if (!token) return;
  storage()?.setItem(KEY, JSON.stringify({ token, phone } satisfies Stored));
}

export function getParentToken(): string | null {
  const raw = storage()?.getItem(KEY);
  if (!raw) return null;
  try {
    return (JSON.parse(raw) as Stored).token || null;
  } catch {
    return null;
  }
}

export function clearParentSession() {
  storage()?.removeItem(KEY);
}

/** Adds parent_token to a function body when this tab holds one. */
export function withParentToken<T extends Record<string, unknown>>(body: T): T & { parent_token?: string } {
  const token = getParentToken();
  return token ? { ...body, parent_token: token } : body;
}
