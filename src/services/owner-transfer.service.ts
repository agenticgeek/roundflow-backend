import { createHash, randomBytes } from "crypto";
import { Prisma, UserRole } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { AppError } from "../lib/app-error";
import { getTenantPrismaForSchema } from "../lib/tenant-prisma-manager";
import { isMailerConfigured, mailerConfig } from "../lib/mailer/config";
import { buildFromHeader } from "../lib/mailer/sender";
import { renderEmail } from "../lib/mailer/template";
import { clearProfileCache } from "../middleware/requireTenantAccess";
import { isValidEmail } from "../lib/validation";
import { getMailer } from "./email.service";

// Moves an ADMIN's own Profile to another login (same person with a new email, or a handover). Only
// Profile.supabaseUserId changes, and the name when the new owner gives one: role, tenant, settings and profile id
// stay. Supabase logins are never edited.
//
// The link's token is 32 random bytes; only its SHA-256 is stored, it travels in request bodies and the URL fragment
// (so it reaches no access log), and the API never returns it. The token alone is not enough: the caller must also be
// signed in with the address it was sent to.
//
// Row states: pending = pendingProfileId set (unique, so one per profile); accepted = pendingProfileId null and
// acceptedAt set; replaced = overwritten in place; cancelled = deleted.

export const TRANSFER_TTL_MS = 24 * 3_600_000;

export interface PendingTransfer {
  newEmail: string;
  expiresAt: Date;
  createdAt: Date;
  expired: boolean;
}

type Login = { supabaseUserId: string; email: string };

export const hashTransferToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");
const normaliseEmail = (email: string): string => email.trim().toLowerCase();

// One answer for unknown, expired, used, cancelled and replaced links.
const invalidLink = () =>
  new AppError(410, "This transfer link is no longer valid. It may have expired, been used, cancelled or replaced.", "TRANSFER_LINK_INVALID");
const profileExists = () =>
  new AppError(409, "This login already has a RoundFlow account, so it cannot take over another one.", "PROFILE_EXISTS");
const emailFailed = () =>
  new AppError(503, "We could not send the transfer emails, so the transfer was not started. Please try again later.", "TRANSFER_EMAIL_FAILED");

async function findUsable(token: unknown) {
  if (typeof token !== "string" || token === "") throw invalidLink();
  const row = await prisma.ownerTransfer.findUnique({ where: { tokenHash: hashTransferToken(token) } });
  if (!row || !row.pendingProfileId || row.expiresAt <= new Date()) throw invalidLink();
  return row;
}

async function sendPlatformEmail(to: string, subject: string, bodyText: string, cta?: { label: string; url: string }): Promise<void> {
  const { html, text } = renderEmail({ subject, bodyText, cta, brand: { businessName: "RoundFlow" }, transactional: true });
  await getMailer().send({ from: buildFromHeader("RoundFlow", mailerConfig().fromAddress!), to, subject, html, text });
}

export async function getPendingTransfer(profileId: string): Promise<PendingTransfer | null> {
  const row = await prisma.ownerTransfer.findUnique({
    where: { pendingProfileId: profileId },
    select: { newEmail: true, expiresAt: true, createdAt: true },
  });
  return row && { ...row, expired: row.expiresAt <= new Date() };
}

/** Creates (or replaces) the profile's pending transfer, warns the current address, then emails the link to the new one. */
export async function startTransfer(profileId: string, login: Login, rawNewEmail: string): Promise<PendingTransfer> {
  const newEmail = normaliseEmail(rawNewEmail);
  if (!isValidEmail(newEmail)) throw new AppError(400, "Enter a valid email address", "INVALID_EMAIL_ADDRESS");
  const oldEmail = normaliseEmail(login.email);
  // No address to warn = no transfer.
  if (!oldEmail) throw new AppError(409, "Your login has no email address to warn, so it cannot be transferred.", "TRANSFER_NO_EMAIL");
  if (newEmail === oldEmail) throw new AppError(400, "That is already your sign-in email", "TRANSFER_SAME_EMAIL");
  if (!isMailerConfigured()) throw emailFailed();

  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const fields = {
    profileId,
    fromSupabaseUserId: login.supabaseUserId,
    fromEmail: oldEmail,
    newEmail,
    tokenHash: hashTransferToken(token),
    expiresAt: new Date(now.getTime() + TRANSFER_TTL_MS),
    createdAt: now,
  };
  await prisma.ownerTransfer.upsert({
    where: { pendingProfileId: profileId },
    create: { ...fields, pendingProfileId: profileId },
    update: fields,
  });

  try {
    // Warning first: the link never goes out unless the current owner was told.
    await sendPlatformEmail(
      oldEmail,
      "Your RoundFlow account is being transferred",
      `Someone signed in as ${oldEmail} asked to move this RoundFlow account to ${newEmail}.\n\n` +
        "Once the link sent to that address is accepted, your current login will no longer open this account.\n\n" +
        "If this was not you, sign in now, open Settings > Account transfer and cancel it, then change your password."
    );
    await sendPlatformEmail(
      newEmail,
      "Take over a RoundFlow account",
      `${oldEmail} wants to transfer their RoundFlow account to this email address.\n\n` +
        `Open the link, then sign in or create a login with ${newEmail}. The link works once and expires in 24 hours.\n\n` +
        "If you were not expecting this, ignore this email. Do not forward it.",
      // Fragment, not query: browsers do not send it to the web host.
      { label: "Accept the transfer", url: `${process.env.INVITE_BASE_URL!}/accept-transfer#token=${token}` }
    );
  } catch (err) {
    console.error("[owner-transfer] email failed:", (err as Error).message);
    await prisma.ownerTransfer.deleteMany({ where: { tokenHash: fields.tokenHash } }).catch((e: Error) => {
      console.error("[owner-transfer] could not remove the unsent transfer:", e.message);
    });
    throw emailFailed();
  }
  return { newEmail, expiresAt: fields.expiresAt, createdAt: now, expired: false };
}

/** Returns whether there was a pending transfer to cancel. */
export async function cancelTransfer(profileId: string): Promise<boolean> {
  return (await prisma.ownerTransfer.deleteMany({ where: { pendingProfileId: profileId } })).count > 0;
}

/** What the accept page shows. Only someone holding the link, which was sent to that address, can read it. */
export async function previewTransfer(token: unknown): Promise<{ email: string; expiresAt: Date }> {
  const row = await findUsable(token);
  return { email: row.newEmail, expiresAt: row.expiresAt };
}

export async function acceptTransfer(token: unknown, login: Login, name?: string): Promise<void> {
  const transfer = await findUsable(token);
  if (normaliseEmail(login.email) !== transfer.newEmail) {
    throw new AppError(403, "This transfer was sent to a different email address", "TRANSFER_EMAIL_MISMATCH");
  }
  const existing = await prisma.profile.findUnique({ where: { supabaseUserId: login.supabaseUserId }, select: { id: true } });
  if (existing) throw profileExists();

  try {
    await prisma.$transaction(async (tx) => {
      const now = new Date();
      // Uses the token up. A simultaneous accept, cancel or replacement waits on this row, then matches nothing.
      const claimed = await tx.ownerTransfer.updateMany({
        where: { id: transfer.id, tokenHash: transfer.tokenHash, pendingProfileId: transfer.profileId, expiresAt: { gt: now } },
        data: { pendingProfileId: null, acceptedAt: now, toSupabaseUserId: login.supabaseUserId },
      });
      if (claimed.count !== 1) throw invalidLink();
      // Only while the profile still belongs to the login that asked, and is still an ADMIN.
      const moved = await tx.profile.updateMany({
        where: { id: transfer.profileId, supabaseUserId: transfer.fromSupabaseUserId, role: UserRole.ADMIN },
        data: { supabaseUserId: login.supabaseUserId, ...(name ? { name } : {}) },
      });
      if (moved.count !== 1) throw invalidLink();

      // Tenant schema, last: a failure here rolls the move back.
      const { tenant } = await tx.profile.findUniqueOrThrow({ where: { id: transfer.profileId }, select: { tenant: true } });
      const tp = getTenantPrismaForSchema(tenant.schemaName);
      await tp.$transaction([
        // The previous owner's phone must stop receiving this business's push notifications.
        tp.device.deleteMany({ where: { profileId: transfer.profileId } }),
        // Chat rows from before D-4 hold the login id instead of the profile id: keep them with the profile. Their
        // clientMsgId only de-duplicates retries and could clash on the (round, sender, clientMsgId) key, so it goes.
        tp.chatMessage.updateMany({
          where: { senderProfileId: transfer.fromSupabaseUserId },
          data: { senderProfileId: transfer.profileId, clientMsgId: null },
        }),
        tp.activityLog.create({
          data: {
            type: "OWNER_TRANSFER_ACCEPTED",
            message: `Account transferred: the sign-in email is now ${transfer.newEmail}`,
            actorId: transfer.profileId,
            actorRole: UserRole.ADMIN,
          },
        }),
      ]);
    });
  } catch (err) {
    // The caller got a profile of their own between the check and the move.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw profileExists();
    throw err;
  }
  clearProfileCache(transfer.fromSupabaseUserId);

  // Best effort: the account has already moved.
  if (transfer.fromEmail) {
    await sendPlatformEmail(
      transfer.fromEmail,
      "Your RoundFlow account has been transferred",
      `This RoundFlow account now belongs to ${transfer.newEmail}. Your previous login no longer opens it.\n\n` +
        "If you did not expect this, contact RoundFlow support straight away."
    ).catch((err: Error) => console.error("[owner-transfer] completion email failed:", err.message));
  }
}

/**
 * POST /auth/signup guard: a login without a profile must not be given a new business when it just handed its account
 * over, or while a transfer to its own address is waiting. Callers only ever learn about their own login.
 */
export async function assertSignupNotBlockedByTransfer(login: Login): Promise<void> {
  const row = await prisma.ownerTransfer.findFirst({
    where: {
      OR: [
        { fromSupabaseUserId: login.supabaseUserId, acceptedAt: { not: null } },
        { newEmail: normaliseEmail(login.email), pendingProfileId: { not: null }, expiresAt: { gt: new Date() } },
      ],
    },
    orderBy: { createdAt: "desc" },
    select: { acceptedAt: true },
  });
  if (!row) return;
  if (row.acceptedAt) {
    throw new AppError(403, "This RoundFlow account was transferred to another login. Sign in with the new email address.", "ACCOUNT_TRANSFERRED");
  }
  throw new AppError(409, "A RoundFlow account is waiting to be transferred to this email. Open the link in the transfer email to finish.", "TRANSFER_PENDING");
}
