import { Router } from "express";
import type { Request, RequestHandler, Response } from "express";
import argon2 from "argon2";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import type { OAuthProfile } from "../auth/passport.js";
import { passport } from "../auth/passport.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { findLinkedOAuthUser, linkOAuthIdentity, resolveOAuthSignIn } from "../services/oauth.service.js";
import { startUserSession } from "../services/session.service.js";

const router = Router();

const loginSchema = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  password: z.string().min(1).max(128),
}).strict();

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(128).optional(),
  newPassword: z.string().min(12).max(128),
}).strict();

const loginLimiter = rateLimit({ limit: 10, windowMs: 15 * 60 * 1000, standardHeaders: "draft-8", legacyHeaders: false });
const dummyPasswordHash = argon2.hash("vestry-invalid-login-placeholder", { type: argon2.argon2id });

router.post("/login", loginLimiter, async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Sign-in details are invalid", details: z.flattenError(parsed.error) } });
    return;
  }

  const user = await prisma.user.findUnique({
    where: { email: parsed.data.email },
    include: { assignments: { where: { endedAt: null }, select: { role: true } } },
  });
  const hashToVerify = user?.passwordHash ?? await dummyPasswordHash;
  const passwordMatches = await argon2.verify(hashToVerify, parsed.data.password).catch(() => false);

  if (!user || user.disabledAt || user.assignments.length === 0 || !user.passwordHash || !passwordMatches) {
    res.status(401).json({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
    return;
  }

  const signedInUser = await prisma.user.update({
    where: { id: user.id },
    data: { sessionVersion: { increment: 1 } },
    select: { id: true, parishId: true, sessionVersion: true, name: true, email: true },
  });
  await startUserSession(req, signedInUser);

  res.status(200).json({
    user: { id: signedInUser.id, name: signedInUser.name, email: signedInUser.email, roles: user.assignments.map(({ role }) => role) },
    parishId: signedInUser.parishId,
  });
});

router.post("/logout", async (req, res) => {
  await new Promise<void>((resolve, reject) => {
    req.session.destroy((error) => (error ? reject(error) : resolve()));
  });
  res.clearCookie("vestry.sid", { httpOnly: true, secure: env.NODE_ENV === "production", sameSite: "lax" });
  res.status(204).end();
});

router.get("/me", requireAuth, async (_req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const user = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: {
      id: true,
      email: true,
      name: true,
      parish: { select: { id: true, name: true, logoUrl: true, currencyCode: true } },
      assignments: { where: { endedAt: null }, select: { role: true } },
    },
  });
  if (!user) {
    res.status(401).json({ error: { code: "SESSION_EXPIRED", message: "This session is no longer valid" } });
    return;
  }

  res.status(200).json({
    user: { id: user.id, name: user.name, email: user.email, roles: user.assignments.map(({ role }) => role) },
    parish: user.parish,
  });
});

router.post("/password", requireAuth, async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const parsed = passwordChangeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Password details are invalid", details: z.flattenError(parsed.error) } });
    return;
  }

  const user = await prisma.user.findUnique({ where: { id: auth.userId }, select: { id: true, parishId: true, passwordHash: true, sessionVersion: true } });
  if (!user) {
    res.status(401).json({ error: { code: "SESSION_EXPIRED", message: "This session is no longer valid" } });
    return;
  }
  if (user.passwordHash) {
    const matches = parsed.data.currentPassword
      ? await argon2.verify(user.passwordHash, parsed.data.currentPassword).catch(() => false)
      : false;
    if (!matches) {
      res.status(400).json({ error: { code: "CURRENT_PASSWORD_REQUIRED", message: "The current password is incorrect" } });
      return;
    }
  }

  const passwordHash = await argon2.hash(parsed.data.newPassword, { type: argon2.argon2id });
  const updated = await prisma.$transaction(async (tx) => {
    const changed = await tx.user.update({
      where: { id: user.id },
      data: { passwordHash, sessionVersion: { increment: 1 } },
      select: { id: true, parishId: true, sessionVersion: true, name: true, email: true },
    });
    await tx.auditEvent.create({
      data: {
        parishId: user.parishId,
        actorUserId: user.id,
        action: "PASSWORD_CHANGED",
        entityType: "User",
        entityId: user.id,
      },
    });
    return changed;
  });

  await startUserSession(req, updated);
  res.status(204).end();
});

router.get("/google", startOAuthLogin("google"));
router.get("/facebook", startOAuthLogin("facebook"));
router.get("/google/callback", oauthCallback("google"));
router.get("/facebook/callback", oauthCallback("facebook"));

router.get("/google/link", requireAuth, startOAuthLink("google"));
router.get("/facebook/link", requireAuth, startOAuthLink("facebook"));

function startOAuthLogin(provider: "google" | "facebook"): RequestHandler {
  return (req, res, next) => {
    delete req.session.oauthLinkUserId;
    req.session.save((error) => {
      if (error) return next(error);
      const options = provider === "google"
        ? { scope: ["email", "profile"] }
        : { scope: ["email"] };
      passport.authenticate(provider, options)(req, res, next);
    });
  };
}

function oauthCallback(provider: "google" | "facebook"): RequestHandler {
  return (req, res, next) => {
    passport.authenticate(provider, { session: false }, (error: unknown, candidate: unknown) => {
      void (async () => {
        if (req.session.oauthLinkUserId) {
          await completeOAuthLink(req, res, candidate, error);
          return;
        }

        if (error || !isOAuthProfile(candidate)) {
          redirectAuth(res, "failed", "provider_sign_in_failed");
          return;
        }

        const account = await findLinkedOAuthUser(candidate) ?? await resolveOAuthSignIn(candidate);
        if (!account) {
          redirectAuth(res, "failed", "invitation_required_or_account_not_linked");
          return;
        }

        const activeUser = await prisma.user.update({
          where: { id: account.id },
          data: { sessionVersion: { increment: 1 } },
          select: { id: true, parishId: true, sessionVersion: true },
        });
        await startUserSession(req, activeUser);
        redirectAuth(res, "success", "signed_in");
      })().catch(next);
    })(req, res, next);
  };
}

function startOAuthLink(provider: "google" | "facebook"): RequestHandler {
  return (req, res, next) => {
    const auth = res.locals.auth;
    if (!auth) return;
    req.session.oauthLinkUserId = auth.userId;
    req.session.save((error) => {
      if (error) return next(error);
      const options = provider === "google"
        ? { scope: ["email", "profile"] }
        : { scope: ["email"] };
      passport.authenticate(provider, options)(req, res, next);
    });
  };
}

async function completeOAuthLink(req: Request, res: Response, candidate: unknown, error: unknown): Promise<void> {
  const userId = req.session.oauthLinkUserId;
  delete req.session.oauthLinkUserId;
  if (error || !isOAuthProfile(candidate) || !userId || userId !== req.session.userId) {
    await saveSession(req);
    redirectAuth(res, "failed", "provider_link_failed");
    return;
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { assignments: { where: { endedAt: null }, select: { role: true } } },
  });
  if (!user || user.disabledAt || user.assignments.length === 0 || user.sessionVersion !== req.session.sessionVersion) {
    await saveSession(req);
    redirectAuth(res, "failed", "session_expired");
    return;
  }

  try {
    await linkOAuthIdentity(user.id, candidate);
    await saveSession(req);
    redirectAuth(res, "success", "provider_linked");
  } catch {
    await saveSession(req);
    redirectAuth(res, "failed", "provider_email_must_match_account");
  }
}

function isOAuthProfile(value: unknown): value is OAuthProfile {
  if (!value || typeof value !== "object") return false;
  const profile = value as Partial<OAuthProfile>;
  return (profile.provider === "GOOGLE" || profile.provider === "FACEBOOK")
    && typeof profile.providerAccountId === "string"
    && typeof profile.email === "string"
    && typeof profile.name === "string"
    && typeof profile.emailVerified === "boolean";
}

function redirectAuth(res: Response, status: "success" | "failed", reason: string): void {
  const redirectUrl = new URL("/auth/callback", env.APP_ORIGIN);
  redirectUrl.searchParams.set("status", status);
  redirectUrl.searchParams.set("reason", reason);
  res.redirect(302, redirectUrl.toString());
}

function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.save((error) => (error ? reject(error) : resolve()));
  });
}

export { router as authRouter };

