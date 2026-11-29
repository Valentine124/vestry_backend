import { Router } from "express";
import type { Request, Response } from "express";
import argon2 from "argon2";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { startUserSession } from "../services/session.service.js";

const router = Router();

const setupSchema = z.object({
  parishName: z.string().trim().min(2).max(160),
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  password: z.string().min(12).max(128),
}).strict();

const setupLimiter = rateLimit({
  limit: 5,
  windowMs: 60 * 60 * 1000,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

router.get("/status", async (_req, res) => {
  const parish = await prisma.parish.findUnique({
    where: { instanceKey: "primary" },
    select: { id: true },
  });

  res.status(200).json({ setupRequired: parish === null });
});

router.post("/", setupLimiter, async (req: Request, res: Response) => {
  const parsed = setupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "The setup details are invalid",
        details: z.flattenError(parsed.error),
      },
    });
    return;
  }

  const alreadyInitialized = await prisma.parish.findUnique({
    where: { instanceKey: "primary" },
    select: { id: true },
  });
  if (alreadyInitialized) {
    res.status(409).json({ error: { code: "SETUP_ALREADY_CLAIMED", message: "Parish setup has already been claimed" } });
    return;
  }

  const passwordHash = await argon2.hash(parsed.data.password, { type: argon2.argon2id });

  try {
    const created = await prisma.$transaction(async (tx) => {
      const parish = await tx.parish.create({ data: { name: parsed.data.parishName } });
      const chairman = await tx.user.create({
        data: {
          parishId: parish.id,
          email: parsed.data.email,
          name: parsed.data.name,
          passwordHash,
        },
      });

      await tx.roleAssignment.create({
        data: {
          parishId: parish.id,
          userId: chairman.id,
          role: "CHAIRMAN",
        },
      });

      await tx.auditEvent.create({
        data: {
          parishId: parish.id,
          actorUserId: chairman.id,
          action: "PARISH_CREATED",
          entityType: "Parish",
          entityId: parish.id,
        },
      });

      return { parish, chairman };
    });

    await startUserSession(req, created.chairman);

    res.status(201).json({
      parish: {
        id: created.parish.id,
        name: created.parish.name,
        currencyCode: created.parish.currencyCode,
        logoUrl: created.parish.logoUrl,
      },
      user: {
        id: created.chairman.id,
        name: created.chairman.name,
        email: created.chairman.email,
        role: "CHAIRMAN",
      },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: { code: "SETUP_ALREADY_CLAIMED", message: "Parish setup has already been claimed" } });
      return;
    }
    throw error;
  }
});

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

export { router as setupRouter };

