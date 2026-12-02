import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

const payload = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("jsonwebtoken", () => ({
  default: { verify: (_t: string, _k: unknown, _o: unknown, cb: (e: null, d: unknown) => void) => cb(null, payload.value) },
}));

import { requireAuth } from "../requireAuth";
import { assertRecentSignIn, lastSignInAt } from "../../lib/recent-sign-in";

const NOW = 1_800_000_000;

describe("requireAuth sign-in time", () => {
  it("takes it from the verified JWT's amr claim, never from iat", async () => {
    const run = async (extra: Record<string, unknown>) => {
      payload.value = { sub: "sb1", email: "a@b.co", iat: NOW, ...extra };
      const req = { headers: { authorization: "Bearer t" } } as unknown as Request;
      const next = vi.fn();
      await requireAuth(req, {} as Response, next);
      expect(next).toHaveBeenCalledOnce();
      return req.user;
    };
    expect(await run({ amr: [{ method: "oauth", timestamp: NOW }] })).toEqual({ supabaseUserId: "sb1", email: "a@b.co", signedInAt: NOW });
    expect((await run({}))?.signedInAt).toBeUndefined();
  });
});

describe("lastSignInAt", () => {
  it("uses the newest interactive method", () => {
    expect(lastSignInAt([{ method: "password", timestamp: 10 }, { method: "totp", timestamp: 20 }])).toBe(20);
  });

  it.each([
    ["no claim", undefined],
    ["a string claim", "password"],
    ["the RFC 8176 string form", ["password"]],
    ["an empty list", []],
    ["non-interactive or unknown methods", [{ method: "token_refresh", timestamp: 9 }, { method: "anonymous", timestamp: 9 }]],
    ["malformed entries", [null, { method: "password" }, { method: "password", timestamp: "9" }, { method: 1, timestamp: 9 }]],
  ])("is undefined for %s", (_label, amr) => {
    expect(lastSignInAt(amr)).toBeUndefined();
  });
});

describe("assertRecentSignIn", () => {
  const ok = (signedInAt?: number) => {
    try {
      assertRecentSignIn({ signedInAt }, NOW * 1000);
      return true;
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 403, code: "RECENT_SIGN_IN_REQUIRED" });
      return false;
    }
  };
  it("allows exactly 10 minutes and a little clock skew, and fails closed otherwise", () => {
    expect([NOW, NOW - 600, NOW + 60].map(ok)).toEqual([true, true, true]);
    expect([NOW - 601, NOW + 61, undefined].map(ok)).toEqual([false, false, false]);
  });
});
