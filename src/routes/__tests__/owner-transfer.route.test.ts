import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

// Owner email transfer, end to end through the real router, service, requireTenantAccess (with its profile cache),
// requireAdmin and POST /auth/signup. Only the JWT check, the mailer and the two databases are faked; the public
// database is a small in-memory one so single use and rollback are really exercised.

type Transfer = {
  id: string; profileId: string; pendingProfileId: string | null; fromSupabaseUserId: string; toSupabaseUserId?: string;
  newEmail: string; tokenHash: string; expiresAt: Date; acceptedAt: Date | null; createdAt: Date;
};
type ProfileRow = { id: string; supabaseUserId: string; tenantId: string; role: string; name: string; preferences: unknown };

const db = vi.hoisted(() => ({
  transfers: [] as Transfer[],
  profiles: [] as ProfileRow[],
  tenantsCreated: 0,
  beforeClaim: null as null | (() => Promise<void> | void),
  beforeMove: null as null | (() => void),
  failDelete: false,
}));

const prismaMock = vi.hoisted(() => {
  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([k, cond]: [string, any]) => {
      if (k === "OR") return cond.some((c: any) => matches(row, c));
      const v = row[k] ?? null;
      if (cond !== null && typeof cond === "object") return "gt" in cond ? v > cond.gt : v !== null; // { gt } | { not: null }
      return v === cond;
    });
  const withTenant = (p: any) => p && { ...p, tenant: { id: p.tenantId, schemaName: "t_aaaaaaaaaaaaaaaaaaaa" } };
  const make = (undo: Array<() => void> | null) => {
    const updateMany = (rows: any[], where: any, data: any) => {
      const hit = rows.filter((r) => matches(r, where));
      for (const r of hit) {
        const before = { ...r };
        undo?.push(() => Object.assign(r, before));
        Object.assign(r, data);
      }
      return { count: hit.length };
    };
    return {
      ownerTransfer: {
        findUnique: async ({ where, select }: any) => {
          const r: any = db.transfers.find((t) => matches(t, where));
          return r ? Object.fromEntries(Object.entries(r).filter(([k]) => !select || select[k])) : null;
        },
        findFirst: async ({ where }: any) => db.transfers.find((t) => matches(t, where)) ?? null,
        upsert: async ({ where, create, update }: any) => {
          const row = db.transfers.find((t) => matches(t, where));
          if (row) return Object.assign(row, update);
          db.transfers.push({ id: `tr${db.transfers.length + 1}`, acceptedAt: null, ...create });
        },
        updateMany: async ({ where, data }: any) => {
          await db.beforeClaim?.();
          return updateMany(db.transfers, where, data);
        },
        deleteMany: async ({ where }: any) => {
          if (db.failDelete) throw new Error("db down");
          const keep = db.transfers.filter((t) => !matches(t, where));
          const count = db.transfers.length - keep.length;
          db.transfers = keep;
          return { count };
        },
      },
      tenant: { create: async () => { db.tenantsCreated += 1; return { id: "new-tenant" }; } },
      profile: {
        findUnique: async ({ where }: any) => withTenant(db.profiles.find((p) => matches(p, where)) ?? null),
        findUniqueOrThrow: async ({ where }: any) => withTenant(db.profiles.find((p) => matches(p, where))),
        create: async ({ data }: any) => { const p = { id: "new", preferences: null, ...data }; db.profiles.push(p); return withTenant(p); },
        updateMany: async ({ where, data }: any) => {
          db.beforeMove?.();
          if (db.profiles.some((p) => p.supabaseUserId === data.supabaseUserId)) {
            const { Prisma } = await import("@prisma/client");
            throw new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "x" });
          }
          return updateMany(db.profiles, where, data);
        },
      },
    };
  };
  return {
    ...make(null),
    $transaction: async (fn: any) => {
      const undo: Array<() => void> = [];
      try {
        return await fn(make(undo));
      } catch (err) {
        undo.reverse().forEach((u) => u());
        throw err;
      }
    },
  };
});
vi.mock("../../lib/prisma", () => ({ prisma: prismaMock }));

const tenant = vi.hoisted(() => ({ deleteDevices: vi.fn(), updateChat: vi.fn(), createLog: vi.fn() }));
vi.mock("../../lib/tenant-prisma-manager", () => ({
  getTenantPrismaForSchema: () => ({
    device: { deleteMany: tenant.deleteDevices },
    chatMessage: { updateMany: tenant.updateChat },
    activityLog: { create: tenant.createLog },
    $transaction: (ops: unknown[]) => Promise.all(ops),
  }),
}));
vi.mock("../../lib/tenant-provisioning", () => ({ provisionTenantSchema: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/tenant-defaults", () => ({ seedTenantDefaults: vi.fn().mockResolvedValue(undefined) }));
// The login comes from headers; x-signed-in-ago is the age of the last sign-in in seconds ("none" = no amr claim).
vi.mock("../../middleware/requireAuth", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const id = req.headers["x-user"];
    if (!id) return res.status(401).json({ error: "Unauthorized" });
    const ago = req.headers["x-signed-in-ago"] ?? "5";
    req.user = { supabaseUserId: id, email: req.headers["x-email"] ?? "", signedInAt: ago === "none" ? undefined : Date.now() / 1000 - Number(ago) };
    next();
  },
}));

import { createApp } from "../../server/bootstrap";
import { createOwnerTransferRouter } from "../owner-transfer";
import { errorHandler } from "../../lib/error-handler";
import { clearProfileCache } from "../../middleware/requireTenantAccess";
import { hashTransferToken } from "../../services/owner-transfer.service";
import { setMailer } from "../../services/email.service";

const send = vi.fn();
const app = createApp({ allowedOrigins: [], readiness: { ready: true }, env: { RATE_LIMIT_DISABLED: "true" } });

type Who = { user: string; email: string; ago?: string };
const OWNER: Who = { user: "sb-old", email: "Old@Example.com" };
const NEW_OWNER: Who = { user: "sb-new", email: "New@Example.COM" };
const call = (method: "get" | "post" | "delete", path: string, who?: Who, body?: object) => {
  let r = request(app)[method](path);
  if (who) r = r.set("x-user", who.user).set("x-email", who.email).set("x-signed-in-ago", who.ago ?? "5");
  return body ? r.send(body) : r;
};
const start = (newEmail = "new@example.com", who = OWNER) => call("post", "/owner-transfer", who, { newEmail });
const accept = (token: unknown, who: Who = NEW_OWNER) => call("post", "/owner-transfer/accept", who, { token });
const emailsTo = (to: string) => send.mock.calls.map(([e]) => e).filter((e) => e.to === to);
const lastToken = (to = "new@example.com") => /#token=([\w-]+)/.exec(emailsTo(to).at(-1)!.text)![1];

let logged: string;
beforeEach(() => {
  db.transfers = [];
  db.profiles = [
    { id: "p1", supabaseUserId: "sb-old", tenantId: "ten1", role: "ADMIN", name: "Olive", preferences: { a: 1 } },
    { id: "p2", supabaseUserId: "sb-mgr", tenantId: "ten1", role: "MANAGER", name: "Mia", preferences: null },
    { id: "p3", supabaseUserId: "sb-tech", tenantId: "ten1", role: "TECHNICIAN", name: "Tom", preferences: null },
  ];
  db.tenantsCreated = 0;
  db.beforeClaim = null;
  db.beforeMove = null;
  db.failDelete = false;
  vi.clearAllMocks();
  for (const fn of Object.values(tenant)) fn.mockResolvedValue({ count: 0 });
  send.mockReset().mockResolvedValue({ messageId: "m" });
  setMailer({ send } as never);
  vi.stubEnv("SES_REGION", "eu-west-2");
  vi.stubEnv("SES_FROM_DOMAIN_ADDRESS", "notifications@mail.test");
  vi.stubEnv("INVITE_BASE_URL", "https://app.test");
  for (const p of ["sb-old", "sb-mgr", "sb-tech", "sb-new"]) clearProfileCache(p);
  logged = "";
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...a) => { logged += a.map(String).join(" "); });
  }
});
afterEach(() => {
  setMailer(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("starting a transfer", () => {
  it("warns the old address, then sends the link to the new one; stores only a hash and returns no token", async () => {
    const res = await start(" New@Example.com ");
    expect(res.status).toBe(201);
    expect(res.body.pending).toMatchObject({ newEmail: "new@example.com", expired: false });
    expect(send.mock.calls.map(([e]) => e.to)).toEqual(["old@example.com", "new@example.com"]);
    expect(emailsTo("old@example.com")[0].text).toContain("new@example.com");
    expect(emailsTo("old@example.com")[0].text).not.toContain("token");
    expect(emailsTo("new@example.com")[0].html).toContain("https://app.test/accept-transfer#token=");

    const token = lastToken();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(db.transfers).toHaveLength(1);
    expect(db.transfers[0].tokenHash).toBe(hashTransferToken(token));
    expect(db.transfers[0].expiresAt.getTime() - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    const pending = await call("get", "/owner-transfer", OWNER);
    expect(pending.body.pending).toMatchObject({ newEmail: "new@example.com", expired: false });
    for (const text of [JSON.stringify(db.transfers), JSON.stringify(res.body), JSON.stringify(pending.body), JSON.stringify(tenant.createLog.mock.calls), logged]) {
      expect(text).not.toContain(token);
    }
    expect(JSON.stringify([res.body, pending.body])).not.toContain(db.transfers[0].tokenHash);
    expect(tenant.createLog).toHaveBeenCalledWith({ data: expect.objectContaining({ type: "OWNER_TRANSFER_STARTED", actorId: "p1" }) });
  });

  it.each(["sb-mgr", "sb-tech"])("refuses %s (not an ADMIN) on every management route", async (user) => {
    const who = { user, email: "x@example.com" };
    for (const res of [await start("new@example.com", who), await call("get", "/owner-transfer", who), await call("delete", "/owner-transfer", who)]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("ADMIN_ONLY");
    }
    expect(db.transfers).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["none", "601", "-120"])("refuses a missing, stale or future sign-in time (%s)", async (ago) => {
    const res = await start("new@example.com", { ...OWNER, ago });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("RECENT_SIGN_IN_REQUIRED");
    expect(db.transfers).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("acts only on the caller's own profile, whatever the body says", async () => {
    await call("post", "/owner-transfer", OWNER, { newEmail: "new@example.com", profileId: "p2", tenantId: "other", role: "MANAGER" });
    expect(db.transfers[0]).toMatchObject({ profileId: "p1", fromSupabaseUserId: "sb-old" });
  });

  it("answers the same whether or not the new address already has an account", async () => {
    const free = await start("free@example.com");
    const taken = await start("mia@example.com");
    expect([free.status, Object.keys(free.body.pending)]).toEqual([taken.status, Object.keys(taken.body.pending)]);
  });

  it("validates the address", async () => {
    expect((await start("nope")).body.code).toBe("INVALID_EMAIL_ADDRESS");
    expect((await start("OLD@example.com")).body.code).toBe("TRANSFER_SAME_EMAIL");
    expect((await start("new@example.com", { user: "sb-old", email: "" })).body.code).toBe("TRANSFER_NO_EMAIL");
    expect((await call("post", "/owner-transfer", OWNER, {})).status).toBe(400);
    expect(db.transfers).toHaveLength(0);
  });

  it("does not start when email is not configured", async () => {
    vi.stubEnv("SES_REGION", "");
    const res = await start();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("TRANSFER_EMAIL_FAILED");
    expect(db.transfers).toHaveLength(0);
  });

  it("sends no link when the warning cannot be sent, and leaves nothing pending", async () => {
    send.mockRejectedValueOnce(new Error("ses down"));
    expect((await start()).status).toBe(503);
    expect(emailsTo("new@example.com")).toHaveLength(0);
    expect(db.transfers).toHaveLength(0);
  });

  it("still answers 503 when the unsent transfer cannot be removed", async () => {
    send.mockRejectedValue(new Error("ses down"));
    db.failDelete = true;
    expect((await start()).body.code).toBe("TRANSFER_EMAIL_FAILED");
    expect(logged).toContain("could not remove the unsent transfer");
  });

  it("an activity log failure does not fail the start", async () => {
    tenant.createLog.mockRejectedValue(new Error("log down"));
    expect((await start()).status).toBe(201);
    expect(logged).toContain("activity log failed");
  });

  it("limits starts per profile", async () => {
    const limited = express().use(express.json()).use("/owner-transfer", createOwnerTransferRouter({ RATE_LIMIT_OWNER_TRANSFER_PER_HOUR: "1" })).use(errorHandler);
    const go = () => request(limited).post("/owner-transfer").set("x-user", "sb-old").set("x-email", "old@example.com").send({ newEmail: "new@example.com" });
    expect((await go()).status).toBe(201);
    expect((await go()).body.code).toBe("RATE_LIMITED");
  });
});

describe("links that no longer work", () => {
  const expectInvalid = async (token: unknown, who = NEW_OWNER) => {
    const a = await accept(token, who);
    const p = await call("post", "/owner-transfer/preview", undefined, { token });
    for (const res of [a, p]) {
      expect(res.status).toBe(410);
      expect(res.body.code).toBe("TRANSFER_LINK_INVALID");
    }
  };

  it("unknown, empty or non-string tokens, and the stored hash itself", async () => {
    await start();
    for (const token of ["nope", "", undefined, { gt: "" }, db.transfers[0].tokenHash]) await expectInvalid(token);
    expect(db.profiles[0].supabaseUserId).toBe("sb-old");
  });

  it("expired", async () => {
    await start();
    db.transfers[0].expiresAt = new Date(Date.now() - 1000);
    await expectInvalid(lastToken());
    expect((await call("get", "/owner-transfer", OWNER)).body.pending.expired).toBe(true);
  });

  it("cancelled", async () => {
    await start();
    expect((await call("delete", "/owner-transfer", OWNER)).status).toBe(204);
    expect(tenant.createLog).toHaveBeenLastCalledWith({ data: expect.objectContaining({ type: "OWNER_TRANSFER_CANCELLED" }) });
    expect((await call("get", "/owner-transfer", OWNER)).body).toEqual({ pending: null });
    await expectInvalid(lastToken());
    // Cancelling again is a no-op.
    tenant.createLog.mockClear();
    expect((await call("delete", "/owner-transfer", OWNER)).status).toBe(204);
    expect(tenant.createLog).not.toHaveBeenCalled();
  });

  it("replaced by a newer one, which works", async () => {
    await start("first@example.com");
    const first = lastToken("first@example.com");
    await start();
    expect(db.transfers).toHaveLength(1);
    await expectInvalid(first, { user: "sb-1", email: "first@example.com" });
    expect((await accept(lastToken())).status).toBe(204);
  });

  it("used", async () => {
    await start();
    expect((await accept(lastToken())).status).toBe(204);
    await expectInvalid(lastToken(), { user: "sb-other", email: "new@example.com" });
    expect(db.profiles[0].supabaseUserId).toBe("sb-new");
  });

  it("the owner was demoted, or the profile moved, after starting", async () => {
    await start();
    db.profiles[0].role = "MANAGER";
    expect((await accept(lastToken())).body.code).toBe("TRANSFER_LINK_INVALID");
    expect(db.profiles[0].supabaseUserId).toBe("sb-old");
    // Rolled back: the token was not used up by the failed attempt.
    expect(db.transfers[0]).toMatchObject({ pendingProfileId: "p1", acceptedAt: null });
  });

  it("cancelled between the check and the claim", async () => {
    await start();
    db.beforeClaim = () => { db.transfers = []; };
    expect((await accept(lastToken())).body.code).toBe("TRANSFER_LINK_INVALID");
    expect(db.profiles[0].supabaseUserId).toBe("sb-old");
  });
});

describe("accepting", () => {
  it("shows the link's holder which address to use", async () => {
    await start();
    const res = await call("post", "/owner-transfer/preview", undefined, { token: lastToken() });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["email", "expiresAt"]);
    expect(res.body.email).toBe("new@example.com");
  });

  it("needs a signed-in caller with the matching email", async () => {
    await start();
    expect((await call("post", "/owner-transfer/accept", undefined, { token: lastToken() })).status).toBe(401);
    for (const email of ["other@example.com", ""]) {
      const res = await accept(lastToken(), { user: "sb-x", email });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("TRANSFER_EMAIL_MISMATCH");
      expect(JSON.stringify(res.body)).not.toContain("new@example.com");
    }
    expect(db.profiles[0].supabaseUserId).toBe("sb-old");
  });

  it("refuses a caller who already has a profile, also when it appears mid-accept", async () => {
    await start();
    const refused = await accept(lastToken(), { user: "sb-mgr", email: "new@example.com" });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("PROFILE_EXISTS");

    db.beforeMove = () => { db.profiles.push({ ...db.profiles[1], id: "p9", supabaseUserId: "sb-new" }); };
    const raced = await accept(lastToken());
    expect(raced.body.code).toBe("PROFILE_EXISTS");
    expect(db.profiles[0].supabaseUserId).toBe("sb-old");
    expect(db.transfers[0].pendingProfileId).toBe("p1");
  });

  it("moves only the login: id, role, tenant, name and settings stay, and no business is created", async () => {
    await start();
    const before = { ...db.profiles[0] };
    const res = await call("post", "/owner-transfer/accept", NEW_OWNER, { token: lastToken(), role: "TECHNICIAN", tenantId: "other", profileId: "p2" });
    expect(res.status).toBe(204);
    expect(db.profiles[0]).toEqual({ ...before, supabaseUserId: "sb-new" });
    expect(db.profiles).toHaveLength(3);
    expect(db.tenantsCreated).toBe(0);
    expect(db.transfers[0]).toMatchObject({ pendingProfileId: null, toSupabaseUserId: "sb-new" });
    expect((await call("get", "/auth/me", NEW_OWNER)).body.id).toBe("p1");
    expect((await call("get", "/owner-transfer", NEW_OWNER)).status).toBe(200);
  });

  it("takes the new owner's name when given, and refuses a blank or over-long one", async () => {
    await start();
    for (const name of ["  ", null, 5, "x".repeat(256)]) {
      expect((await call("post", "/owner-transfer/accept", NEW_OWNER, { token: lastToken(), name })).status).toBe(400);
    }
    expect(db.profiles[0].supabaseUserId).toBe("sb-old");
    expect((await call("post", "/owner-transfer/accept", NEW_OWNER, { token: lastToken(), name: " Nina New " })).status).toBe(204);
    expect(db.profiles[0]).toMatchObject({ id: "p1", supabaseUserId: "sb-new", name: "Nina New" });
  });

  it("tells the old address once the transfer is done; a failed email does not undo it", async () => {
    await start();
    expect(emailsTo("old@example.com")).toHaveLength(1);
    await accept(lastToken());
    const done = emailsTo("old@example.com");
    expect(done.map((e) => e.subject)).toEqual(["Your RoundFlow account is being transferred", "Your RoundFlow account has been transferred"]);
    expect(done[1].text).toContain("new@example.com");
    expect(done[1].text).not.toContain("token");

    db.profiles[0].supabaseUserId = "sb-old";
    clearProfileCache("sb-old");
    await start();
    send.mockRejectedValueOnce(new Error("ses down"));
    expect((await accept(lastToken())).status).toBe(204);
    expect(db.profiles[0].supabaseUserId).toBe("sb-new");
    expect(logged).toContain("completion email failed");
  });

  it("a transfer started before the address was stored still works, without the second email", async () => {
    await start();
    (db.transfers[0] as { fromEmail?: string | null }).fromEmail = null;
    expect((await accept(lastToken())).status).toBe(204);
    expect(emailsTo("old@example.com")).toHaveLength(1);
  });

  it("removes the old phone's push registrations, keeps legacy chat rows with the profile, and logs it", async () => {
    await start();
    await accept(lastToken());
    expect(tenant.deleteDevices).toHaveBeenCalledWith({ where: { profileId: "p1" } });
    expect(tenant.updateChat).toHaveBeenCalledWith({ where: { senderProfileId: "sb-old" }, data: { senderProfileId: "p1", clientMsgId: null } });
    expect(tenant.createLog).toHaveBeenLastCalledWith({ data: expect.objectContaining({ type: "OWNER_TRANSFER_ACCEPTED", actorId: "p1" }) });
  });

  it("rolls everything back when the tenant step fails, and the link still works", async () => {
    await start();
    tenant.createLog.mockRejectedValueOnce(new Error("tenant db down"));
    expect((await accept(lastToken())).status).toBe(500);
    expect(db.profiles[0].supabaseUserId).toBe("sb-old");
    expect((await call("get", "/owner-transfer", OWNER)).body.pending).not.toBeNull();
    expect((await accept(lastToken())).status).toBe(204);
  });

  it("two simultaneous accepts: exactly one wins", async () => {
    await start();
    // Hold both inside the transaction until each has passed every check.
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    db.beforeClaim = () => { if (++waiting === 2) release(); return both; };
    const results = await Promise.all([accept(lastToken()), accept(lastToken(), { user: "sb-new-2", email: "new@example.com" })]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 410]);
    const winner = results[0].status === 204 ? "sb-new" : "sb-new-2";
    expect(db.profiles[0].supabaseUserId).toBe(winner);
    expect(tenant.deleteDevices).toHaveBeenCalledTimes(1);
  });

  it("the old login is refused straight after, although its profile was cached", async () => {
    expect((await call("get", "/owner-transfer", OWNER)).status).toBe(200); // caches the profile
    await start();
    await accept(lastToken());
    const res = await call("get", "/owner-transfer", OWNER);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("NO_PROFILE");
    expect((await call("get", "/auth/me", OWNER)).status).toBe(404);
  });
});

describe("POST /auth/signup never creates a business around a transfer", () => {
  const signup = (who: Who) => call("post", "/auth/signup", who, { name: "N" });

  it("refuses the address a transfer is waiting for, until it expires", async () => {
    await start();
    const res = await signup(NEW_OWNER);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("TRANSFER_PENDING");
    expect(db.tenantsCreated).toBe(0);
    db.transfers[0].expiresAt = new Date(Date.now() - 1000);
    expect((await signup(NEW_OWNER)).status).toBe(201);
  });

  it("refuses the old login after the transfer, but not the new one or strangers", async () => {
    await start();
    await accept(lastToken());
    const res = await signup(OWNER);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ACCOUNT_TRANSFERRED");
    expect((await signup(NEW_OWNER)).status).toBe(200);
    expect(db.tenantsCreated).toBe(0);
    expect((await signup({ user: "sb-stranger", email: "s@example.com" })).status).toBe(201);
  });
});
