import { Router } from "express";
import express from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { requireAuth, requireRole } from "../middleware/auth.middleware.js";
import { lockParishForRoleChange } from "../services/role.service.js";
import { deletePublicObject, publicObjectUrl, putPublicObject } from "../services/storage.service.js";

const router = Router();
const roles = ["CHAIRMAN", "MINISTER", "TREASURER"] as const;
const roleParamSchema = z.enum(roles);
const transferSchema = z.object({ userId: z.string().min(1).max(64) }).strict();
const profileSchema = z.object({
  name: z.string().trim().min(2).max(160).optional(),
  synodName: z.string().trim().min(2).max(160).nullable().optional(),
  presbyteryName: z.string().trim().min(2).max(160).nullable().optional(),
  congregationName: z.string().trim().min(2).max(160).nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "Provide at least one profile field to update");

router.use(requireAuth);

router.get("/profile", async (_req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parish = await prisma.parish.findUnique({
    where: { id: auth.parishId },
    select: { id: true, name: true, synodName: true, presbyteryName: true, congregationName: true, logoUrl: true, currencyCode: true, updatedAt: true },
  });
  if (!parish) return res.status(404).json({ error: { code: "PARISH_NOT_FOUND", message: "Parish not found" } });
  res.status(200).json({ parish });
});

router.patch("/profile", requireRole("CHAIRMAN"), async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = profileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Parish profile details are invalid", details: z.flattenError(parsed.error) } });
  }

  const parish = await prisma.$transaction(async (tx) => {
    const current = await tx.parish.findUnique({ where: { id: auth.parishId }, select: { name: true, synodName: true, presbyteryName: true, congregationName: true } });
    if (!current) return null;
    const updated = await tx.parish.update({
      where: { id: auth.parishId },
      data: {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.synodName !== undefined ? { synodName: parsed.data.synodName } : {}),
        ...(parsed.data.presbyteryName !== undefined ? { presbyteryName: parsed.data.presbyteryName } : {}),
        ...(parsed.data.congregationName !== undefined ? { congregationName: parsed.data.congregationName } : {}),
      },
    });
    await tx.auditEvent.create({
      data: {
        parishId: auth.parishId,
        actorUserId: auth.userId,
        action: "PARISH_PROFILE_UPDATED",
        entityType: "Parish",
        entityId: updated.id,
        metadata: { previous: current, updated: { name: updated.name, synodName: updated.synodName, presbyteryName: updated.presbyteryName, congregationName: updated.congregationName } },
      },
    });
    return updated;
  });
  if (!parish) return res.status(404).json({ error: { code: "PARISH_NOT_FOUND", message: "Parish not found" } });
  res.status(200).json({ parish: { id: parish.id, name: parish.name, synodName: parish.synodName, presbyteryName: parish.presbyteryName, congregationName: parish.congregationName, logoUrl: parish.logoUrl, currencyCode: parish.currencyCode, updatedAt: parish.updatedAt } });
});

router.put(
  "/profile/logo",
  requireRole("CHAIRMAN"),
  express.raw({ type: ["image/png", "image/jpeg", "image/webp"], limit: "5mb" }),
  async (req: Request, res: Response) => {
    const auth = res.locals.auth;
    if (!auth) return;
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(415).json({ error: { code: "UNSUPPORTED_IMAGE", message: "Upload a PNG, JPEG, or WebP logo" } });
    }

    const contentType = req.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const detected = detectImage(req.body);
    if (!detected || detected.contentType !== contentType) {
      return res.status(415).json({ error: { code: "UNSUPPORTED_IMAGE", message: "The uploaded image content does not match PNG, JPEG, or WebP" } });
    }

    const key = `parishes/${auth.parishId}/logo/${randomUUID()}.${detected.extension}`;
    const logoUrl = publicObjectUrl(key);
    await putPublicObject({ key, body: req.body, contentType: detected.contentType });

    let updated: { parish: { id: string; name: string; logoUrl: string | null; currencyCode: string; updatedAt: Date }; previousLogoKey: string | null };
    try {
      updated = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Parish" WHERE "id" = ${auth.parishId} FOR UPDATE`;
        if (locked.length === 0) throw new ParishMissingError();
        const current = await tx.parish.findUniqueOrThrow({ where: { id: auth.parishId } });
        const parish = await tx.parish.update({ where: { id: auth.parishId }, data: { logoUrl, logoKey: key } });
        await tx.auditEvent.create({
          data: {
            parishId: auth.parishId,
            actorUserId: auth.userId,
            action: "PARISH_LOGO_UPDATED",
            entityType: "Parish",
            entityId: parish.id,
            metadata: { previousLogoKey: current.logoKey, newLogoKey: key },
          },
        });
        return {
          parish: { id: parish.id, name: parish.name, logoUrl: parish.logoUrl, currencyCode: parish.currencyCode, updatedAt: parish.updatedAt },
          previousLogoKey: current.logoKey,
        };
      });
    } catch (error) {
      await deletePublicObject(key).catch((cleanupError: unknown) => console.error("Failed to clean up an unreferenced parish logo", cleanupError));
      if (error instanceof ParishMissingError) return res.status(404).json({ error: { code: "PARISH_NOT_FOUND", message: "Parish not found" } });
      throw error;
    }

    if (updated.previousLogoKey) {
      await deletePublicObject(updated.previousLogoKey).catch((error: unknown) => console.error("Failed to remove the previous parish logo", error));
    }
    res.status(200).json({ parish: updated.parish });
  },
);

router.delete("/profile/logo", requireRole("CHAIRMAN"), async (_req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Parish" WHERE "id" = ${auth.parishId} FOR UPDATE`;
    const current = await tx.parish.findUnique({ where: { id: auth.parishId }, select: { logoKey: true } });
    if (!current) return null;
    const parish = await tx.parish.update({ where: { id: auth.parishId }, data: { logoUrl: null, logoKey: null } });
    await tx.auditEvent.create({
      data: {
        parishId: auth.parishId,
        actorUserId: auth.userId,
        action: "PARISH_LOGO_REMOVED",
        entityType: "Parish",
        entityId: parish.id,
        metadata: { previousLogoKey: current.logoKey },
      },
    });
    return { logoKey: current.logoKey };
  });
  if (!result) return res.status(404).json({ error: { code: "PARISH_NOT_FOUND", message: "Parish not found" } });
  if (result.logoKey) await deletePublicObject(result.logoKey).catch((error: unknown) => console.error("Failed to remove parish logo from object storage", error));
  res.status(204).end();
});

router.get("/roles", async (_req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const assignments = await prisma.roleAssignment.findMany({
    where: { parishId: auth.parishId, endedAt: null },
    include: { user: { select: { id: true, name: true, email: true } } },
    orderBy: { assignedAt: "asc" },
  });
  const currentByRole = new Map(assignments.map((assignment) => [assignment.role, {
    userId: assignment.user.id,
    name: assignment.user.name,
    email: assignment.user.email,
    assignedAt: assignment.assignedAt,
  }]));

  res.status(200).json({
    roles: roles.map((role) => ({ role, holder: currentByRole.get(role) ?? null })),
  });
});

router.post("/roles/:role/transfer", requireRole("CHAIRMAN"), async (req: Request<{ role: string }>, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const parsedRole = roleParamSchema.safeParse(req.params["role"]);
  const parsedBody = transferSchema.safeParse(req.body);
  if (!parsedRole.success) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Provide a valid parish role and user ID",
        details: z.flattenError(parsedRole.error),
      },
    });
    return;
  }
  if (!parsedBody.success) {
    res.status(400).json({
      error: { code: "VALIDATION_ERROR", message: "Provide a valid parish role and user ID", details: z.flattenError(parsedBody.error) },
    });
    return;
  }

  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    await lockParishForRoleChange(tx, auth.parishId);

    const chairmanAssignment = await tx.roleAssignment.findFirst({
      where: { parishId: auth.parishId, userId: auth.userId, role: "CHAIRMAN", endedAt: null },
      select: { id: true },
    });
    if (!chairmanAssignment) return { kind: "forbidden" as const };

    const target = await tx.user.findFirst({
      where: { id: parsedBody.data.userId, parishId: auth.parishId, disabledAt: null },
      select: { id: true, name: true, email: true },
    });
    if (!target) return { kind: "user-not-found" as const };

    const current = await tx.roleAssignment.findFirst({
      where: { parishId: auth.parishId, role: parsedRole.data, endedAt: null },
    });
    if (current?.userId === target.id) return { kind: "unchanged" as const, target };

    if (current) {
      await tx.roleAssignment.update({
        where: { id: current.id },
        data: { endedAt: now, changedById: auth.userId },
      });
      await tx.user.update({ where: { id: current.userId }, data: { sessionVersion: { increment: 1 } } });
    }

    const assignment = await tx.roleAssignment.create({
      data: {
        parishId: auth.parishId,
        userId: target.id,
        role: parsedRole.data,
        changedById: auth.userId,
      },
    });
    await tx.user.update({ where: { id: target.id }, data: { sessionVersion: { increment: 1 } } });

    if (parsedRole.data === "CHAIRMAN" && current?.userId === auth.userId) {
      await tx.invitation.updateMany({
        where: { parishId: auth.parishId, createdById: auth.userId, status: "PENDING" },
        data: { status: "REVOKED" },
      });
    }

    await tx.auditEvent.create({
      data: {
        parishId: auth.parishId,
        actorUserId: auth.userId,
        action: current ? "ROLE_TRANSFERRED" : "ROLE_ASSIGNED",
        entityType: "RoleAssignment",
        entityId: assignment.id,
        metadata: {
          role: parsedRole.data,
          previousUserId: current?.userId ?? null,
          newUserId: target.id,
        },
      },
    });

    return { kind: "transferred" as const, assignment, target, previousUserId: current?.userId ?? null };
  });

  if (result.kind === "forbidden") {
    res.status(403).json({ error: { code: "FORBIDDEN", message: "Only the current chairman can change parish role holders" } });
    return;
  }
  if (result.kind === "user-not-found") {
    res.status(404).json({ error: { code: "USER_NOT_FOUND", message: "The new role holder must already have an account in this parish" } });
    return;
  }
  if (result.kind === "unchanged") {
    res.status(200).json({ changed: false, role: parsedRole.data, holder: result.target });
    return;
  }

  res.status(200).json({
    changed: true,
    role: parsedRole.data,
    previousUserId: result.previousUserId,
    holder: { ...result.target, assignedAt: result.assignment.assignedAt },
  });
});

function detectImage(buffer: Buffer): { contentType: string; extension: string } | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { contentType: "image/png", extension: "png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { contentType: "image/jpeg", extension: "jpg" };
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return { contentType: "image/webp", extension: "webp" };
  }
  return null;
}

class ParishMissingError extends Error {}

export { router as parishRouter };

