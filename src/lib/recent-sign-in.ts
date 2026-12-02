import { AppError } from "./app-error";

// Sensitive account actions need the person to have signed in recently, not just to hold a live session. Supabase puts
// one `amr` entry ({ method, timestamp in seconds }) on the JWT per sign-in step, for password and Google alike, and a
// token refresh does not renew it. Anything else (no claim, the string-only RFC 8176 form, unknown methods) counts as
// "not recent": fail closed.

export const RECENT_SIGN_IN_SECONDS = 10 * 60;
const CLOCK_SKEW_SECONDS = 60;

const SIGN_IN_METHODS = new Set([
  "password", "oauth", "otp", "magiclink", "recovery", "email/signup", "sso/saml", "totp", "mfa/totp", "mfa/phone", "mfa/webauthn",
]);

/** Newest interactive sign-in on a verified JWT's `amr` claim, in unix seconds; undefined when there is none. */
export function lastSignInAt(amr: unknown): number | undefined {
  if (!Array.isArray(amr)) return undefined;
  const times = (amr as Array<{ method?: unknown; timestamp?: unknown } | null>)
    .filter((e) => typeof e?.method === "string" && SIGN_IN_METHODS.has(e.method) && Number.isFinite(e.timestamp))
    .map((e) => e!.timestamp as number);
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** 403 RECENT_SIGN_IN_REQUIRED unless the caller signed in within the last 10 minutes (not 401: the session is valid). */
export function assertRecentSignIn(user: { signedInAt?: number }, nowMs = Date.now()): void {
  const age = user.signedInAt === undefined ? NaN : nowMs / 1000 - user.signedInAt;
  if (age >= -CLOCK_SKEW_SECONDS && age <= RECENT_SIGN_IN_SECONDS) return;
  throw new AppError(403, "For your security, please sign in again and then retry.", "RECENT_SIGN_IN_REQUIRED");
}
