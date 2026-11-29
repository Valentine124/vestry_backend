import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ParishRole } from "../../generated/prisma/client.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";

export interface AuthContext {
  userId: string;
  parishId: string;
  roles: ParishRole[];
}

declare global {
  namespace Express {
    interface Locals {
      auth?: AuthContext;
    }
  }
}

export const requireAuth: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
  const { userId, parishId, sessionVersion } = req.session;
  if (!userId || !parishId || sessionVersion === undefined) {
    res.status(401).json({ error: { code: "AUTHENTICATION_REQUIRED", message: "Sign in is required" } });
    return;
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      parishId: true,
      sessionVersion: true,
      disabledAt: true,
      assignments: { where: { endedAt: null }, select: { role: true } },
    },
  });

  if (!user || user.disabledAt || user.assignments.length === 0 || user.parishId !== parishId || user.sessionVersion !== sessionVersion) {
    req.session.destroy(() => undefined);
    res.clearCookie("vestry.sid", {
      httpOnly: true,
      secure: env.NODE_ENV === "production",
      sameSite: "lax",
    });
    res.status(401).json({ error: { code: "SESSION_EXPIRED", message: "This session is no longer valid" } });
    return;
  }

  res.locals.auth = { userId: user.id, parishId: user.parishId, roles: user.assignments.map(({ role }) => role) };
  next();
};

export function requireRole(role: ParishRole): RequestHandler {
  return (_req, res, next) => {
    if (!res.locals.auth?.roles.includes(role)) {
      res.status(403).json({ error: { code: "FORBIDDEN", message: "This action is not allowed for your parish role" } });
      return;
    }
    next();
  };
}

