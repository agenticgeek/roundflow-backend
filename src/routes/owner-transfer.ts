import { Request, RequestHandler, Router } from "express";
import { requireAuth } from "../middleware/requireAuth";
import { requireTenantAccess } from "../middleware/requireTenantAccess";
import { requireAdmin } from "../middleware/requireAdmin";
import { asObject, h, optReqString, requireString } from "../lib/http";
import { MAX_NAME_LENGTH } from "../lib/validation";
import { createLimiter, rateLimitConfig } from "../lib/rate-limit";
import { assertRecentSignIn } from "../lib/recent-sign-in";
import { createReportsService } from "../services/reports.service";
import { acceptTransfer, cancelTransfer, getPendingTransfer, previewTransfer, startTransfer } from "../services/owner-transfer.service";

// Owner email transfer. An ADMIN acts on their OWN profile only: nothing in a request names a profile, role or tenant.
// Tokens are sent in request bodies, never in the path, so they cannot end up in access logs.
export function createOwnerTransferRouter(env: NodeJS.ProcessEnv = process.env): Router {
  const router = Router();
  const admin: RequestHandler[] = [requireAuth, requireTenantAccess, requireAdmin()];
  const limits = rateLimitConfig(env);
  // Per profile: each start sends mail to an address the caller types.
  const startLimiter = createLimiter({ ...limits.ownerTransfer, disabled: limits.disabled, keyGenerator: (req) => req.profile!.id });

  const log = (req: Request, type: string, message: string) =>
    createReportsService(req.tenantPrisma!)
      .logActivity(type, message, req.profile!.id, req.profile!.role)
      .catch((err: Error) => console.error("[owner-transfer] activity log failed:", err.message));

  // GET /owner-transfer -> { pending: { newEmail, expiresAt, createdAt, expired } | null }
  router.get("/", ...admin, h(async (req, res) => res.json({ pending: await getPendingTransfer(req.profile!.id) })));

  // POST /owner-transfer { newEmail } -> same shape. Needs a sign-in within the last 10 minutes.
  router.post("/", ...admin, startLimiter, h(async (req, res) => {
    assertRecentSignIn(req.user!);
    const pending = await startTransfer(req.profile!.id, req.user!, requireString(asObject(req.body).newEmail, "newEmail"));
    await log(req, "OWNER_TRANSFER_STARTED", `Account transfer to ${pending.newEmail} started`);
    return res.status(201).json({ pending });
  }));

  // DELETE /owner-transfer -> 204, also when there was nothing to cancel
  router.delete("/", ...admin, h(async (req, res) => {
    if (await cancelTransfer(req.profile!.id)) await log(req, "OWNER_TRANSFER_CANCELLED", "Account transfer cancelled");
    return res.status(204).send();
  }));

  // POST /owner-transfer/preview { token } -> { email, expiresAt } (public: the new owner may not have a login yet)
  router.post("/preview", h(async (req, res) => res.json(await previewTransfer(asObject(req.body).token))));

  // POST /owner-transfer/accept { token, name? } -> 204; `name` replaces the previous owner's name on the profile. The caller has no profile yet, so only requireAuth applies.
  router.post("/accept", requireAuth, h(async (req, res) => {
    const body = asObject(req.body);
    await acceptTransfer(body.token, req.user!, optReqString(body.name, "name", { maxLength: MAX_NAME_LENGTH })?.trim());
    return res.status(204).send();
  }));

  return router;
}
