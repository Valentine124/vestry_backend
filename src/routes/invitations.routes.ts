import { createHash, randomBytes } from "node:crypto";
import { Router } from "express";
import type { Request, Response } from "express";
import argon2 from "argon2";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { requireAuth, requireRole } from "../middleware/auth.middleware.js";
import { sendParishInvitation } from "../services/email.service.js";
import { startUserSession } from "../services/session.service.js";
import { assignInvitedRole, InvitationAuthorityExpiredError, lockParishForRoleChange } from "../services/role.service.js";
import { env } from "../config/env.js";

const router = Router();
const invitationLifetimeMs = 7 * 24 * 60 * 60 * 1000;

const createInvitationSchema = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  role: z.enum(["MINISTER", "TREASURER"]),
}).strict();

const acceptInvitationSchema = z.object({
  token: z.string().min(43).max(100),
  name: z.string().trim().min(2).max(120).optional(),
  password: z.string().min(12).max(128).optional(),
}).strict();

const sendLimiter = rateLimit({ limit: 10, windowMs: 60 * 60 * 1000, standardHeaders: "draft-8", legacyHeaders: false });
const acceptLimiter = rateLimit({ limit: 10, windowMs: 60 * 60 * 1000, standardHeaders: "draft-8", legacyHeaders: false });

router.get("/", requireAuth, requireRole("CHAIRMAN"), async (_req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const invitations = await prisma.invitation.findMany({
    where: { parishId: auth.parishId },
    orderBy: { createdAt: "desc" },
    select: { id: true, email: true, role: true, status: true, expiresAt: true, acceptedAt: true, createdAt: true },
  });
  res.status(200).json({ invitations });
});

router.post("/", sendLimiter, requireAuth, requireRole("CHAIRMAN"), async (req: Request, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const parsed = createInvitationSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Invitation details are invalid", details: z.flattenError(parsed.error) } });
    return;
  }

  const now = new Date();
  const duplicate = await prisma.invitation.findFirst({
    where: {
      parishId: auth.parishId,
      email: parsed.data.email,
      role: parsed.data.role,
      status: "PENDING",
      expiresAt: { gt: now },
    },
    select: { id: true },
  });
  if (duplicate) {
    res.status(409).json({ error: { code: "INVITATION_ALREADY_PENDING", message: "A valid invitation for this email and role already exists" } });
    return;
  }

  const parish = await prisma.parish.findUnique({ where: { id: auth.parishId }, select: { id: true, name: true } });
  if (!parish) {
    res.status(404).json({ error: { code: "PARISH_NOT_FOUND", message: "Parish not found" } });
    return;
  }

  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(now.getTime() + invitationLifetimeMs);

  const invitation = await prisma.$transaction(async (tx) => {
    const created = await tx.invitation.create({
      data: {
        parishId: auth.parishId,
        createdById: auth.userId,
        email: parsed.data.email,
        role: parsed.data.role,
        tokenHash,
        expiresAt,
      },
      select: { id: true, email: true, role: true, status: true, expiresAt: true, createdAt: true },
    });

    await tx.auditEvent.create({
      data: {
        parishId: auth.parishId,
        actorUserId: auth.userId,
        action: "INVITATION_CREATED",
        entityType: "Invitation",
        entityId: created.id,
        metadata: { role: created.role, email: created.email },
      },
    });

    return created;
  });

  const invitationUrl = new URL("/accept-invitation", env.APP_ORIGIN);
  invitationUrl.searchParams.set("token", rawToken);

  try {
    await sendParishInvitation({
      email: invitation.email,
      parishName: parish.name,
      role: parsed.data.role,
      invitationUrl: invitationUrl.toString(),
    });
  } catch (error) {
    console.error("Invitation email delivery failed", error);
    await prisma.$transaction([
      prisma.invitation.update({ where: { id: invitation.id }, data: { status: "REVOKED" } }),
      prisma.auditEvent.create({
        data: {
          parishId: auth.parishId,
          actorUserId: auth.userId,
          action: "INVITATION_DELIVERY_FAILED",
          entityType: "Invitation",
          entityId: invitation.id,
        },
      }),
    ]);
    res.status(502).json({ error: { code: "INVITATION_DELIVERY_FAILED", message: "The invitation email could not be delivered" } });
    return;
  }

  res.status(201).json({ invitation });
});

router.post("/accept", acceptLimiter, async (req: Request, res: Response) => {
  const parsed = acceptInvitationSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Invitation acceptance details are invalid", details: z.flattenError(parsed.error) } });
    return;
  }

  const tokenHash = hashToken(parsed.data.token);
  const invitation = await prisma.invitation.findUnique({
    where: { tokenHash },
    select: { id: true, parishId: true, email: true, role: true, status: true, expiresAt: true, createdById: true },
  });
  if (!invitation) {
    res.status(404).json({ error: { code: "INVITATION_NOT_FOUND", message: "Invitation is invalid or unavailable" } });
    return;
  }
  if (invitation.status !== "PENDING") {
    res.status(410).json({ error: { code: "INVITATION_UNAVAILABLE", message: "This invitation has already been used or revoked" } });
    return;
  }

  const now = new Date();
  if (invitation.expiresAt <= now) {
    await prisma.invitation.updateMany({ where: { id: invitation.id, status: "PENDING" }, data: { status: "EXPIRED" } });
    res.status(410).json({ error: { code: "INVITATION_EXPIRED", message: "This invitation has expired" } });
    return;
  }

  const existingUser = await prisma.user.findUnique({
    where: { email: invitation.email },
    select: { id: true, parishId: true, sessionVersion: true, disabledAt: true },
  });
  if (!existingUser && (!parsed.data.name || !parsed.data.password)) {
    res.status(400).json({
      error: {
        code: "ACCOUNT_DETAILS_REQUIRED",
        message: "Provide your name and a password of at least 12 characters to create your account",
      },
    });
    return;
  }
  if (existingUser?.disabledAt) {
    res.status(403).json({ error: { code: "ACCOUNT_DISABLED", message: "This account is disabled" } });
    return;
  }

  const passwordHash = !existingUser && parsed.data.password
    ? await argon2.hash(parsed.data.password, { type: argon2.argon2id })
    : null;

  try {
    const accepted = await prisma.$transaction(async (tx) => {
      await lockParishForRoleChange(tx, invitation.parishId);
      const claimed = await tx.invitation.updateMany({
        where: { id: invitation.id, status: "PENDING", expiresAt: { gt: now } },
        data: { status: "ACCEPTED", acceptedAt: now },
      });
      if (claimed.count !== 1) throw new InvitationUnavailableError();

      let user = await tx.user.findUnique({ where: { email: invitation.email } });
      if (user) {
        if (user.disabledAt || user.parishId !== invitation.parishId) throw new AccountUnavailableError();
        user = await tx.user.update({
          where: { id: user.id },
          data: { sessionVersion: { increment: 1 } },
        });
      } else {
        if (!parsed.data.name || !passwordHash) throw new AccountDetailsRequiredError();
        user = await tx.user.create({
          data: {
            parishId: invitation.parishId,
            email: invitation.email,
            name: parsed.data.name,
            passwordHash,
            emailVerifiedAt: now,
          },
        });
      }

      await assignInvitedRole(tx, {
        parishId: invitation.parishId,
        role: invitation.role,
        invitedById: invitation.createdById,
        userId: user.id,
        invitationId: invitation.id,
      }, now);
      await tx.invitation.update({ where: { id: invitation.id }, data: { acceptedByUserId: user.id } });
      await tx.auditEvent.create({
        data: {
          parishId: invitation.parishId,
          actorUserId: user.id,
          action: "INVITATION_ACCEPTED",
          entityType: "Invitation",
          entityId: invitation.id,
          metadata: { role: invitation.role },
        },
      });

      return { id: user.id, parishId: user.parishId, sessionVersion: user.sessionVersion, name: user.name, email: user.email };
    });

    await startUserSession(req, accepted);
    res.status(200).json({
      user: { id: accepted.id, name: accepted.name, email: accepted.email, role: invitation.role },
      parishId: accepted.parishId,
    });
  } catch (error) {
    if (error instanceof InvitationAuthorityExpiredError) {
      await prisma.$transaction([
        prisma.invitation.updateMany({ where: { id: invitation.id, status: "PENDING" }, data: { status: "REVOKED" } }),
        prisma.auditEvent.create({
          data: {
            parishId: invitation.parishId,
            action: "INVITATION_REVOKED_STALE_CHAIRMAN",
            entityType: "Invitation",
            entityId: invitation.id,
          },
        }),
      ]);
      res.status(410).json({ error: { code: "INVITATION_REVOKED", message: "The chairman who issued this invitation is no longer in office. Request a new invitation." } });
      return;
    }
    if (error instanceof InvitationUnavailableError) {
      res.status(410).json({ error: { code: "INVITATION_UNAVAILABLE", message: "This invitation has already been used or expired" } });
      return;
    }
    if (error instanceof AccountUnavailableError) {
      res.status(403).json({ error: { code: "ACCOUNT_UNAVAILABLE", message: "This account cannot accept the invitation" } });
      return;
    }
    if (error instanceof AccountDetailsRequiredError) {
      res.status(400).json({ error: { code: "ACCOUNT_DETAILS_REQUIRED", message: "Name and password are required to create an account" } });
      return;
    }
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: { code: "INVITATION_CONFLICT", message: "The invited parish role has already been filled" } });
      return;
    }
    throw error;
  }
});

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

class InvitationUnavailableError extends Error {}
class AccountUnavailableError extends Error {}
class AccountDetailsRequiredError extends Error {}

export { router as invitationsRouter };

