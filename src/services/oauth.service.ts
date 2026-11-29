import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../db/prisma.js";
import type { OAuthProfile } from "../auth/passport.js";
import { assignInvitedRole, InvitationAuthorityExpiredError, lockParishForRoleChange } from "./role.service.js";

export interface OAuthUser {
  id: string;
  parishId: string;
  sessionVersion: number;
  name: string;
  email: string;
}

export async function resolveOAuthSignIn(profile: OAuthProfile): Promise<OAuthUser | null> {
  const now = new Date();
  const staleInvitation: { value: { id: string; parishId: string } | null } = { value: null };

  try {
    return await prisma.$transaction(async (tx) => {
    const linkedIdentity = await tx.authIdentity.findUnique({
      where: { provider_providerAccountId: { provider: profile.provider, providerAccountId: profile.providerAccountId } },
      include: { user: true },
    });

    if (linkedIdentity) {
      const user = linkedIdentity.user;
      if (user.disabledAt || !await hasActiveRole(tx, user.id, user.parishId)) return null;
      return { id: user.id, parishId: user.parishId, sessionVersion: user.sessionVersion, name: user.name, email: user.email };
    }

    const invitation = await tx.invitation.findFirst({
      where: { email: profile.email, status: "PENDING", expiresAt: { gt: now } },
      orderBy: { createdAt: "desc" },
    });
    if (!invitation || (!profile.emailVerified && profile.provider === "GOOGLE")) return null;
    staleInvitation.value = { id: invitation.id, parishId: invitation.parishId };

    let user = await tx.user.findUnique({ where: { email: profile.email } });
    if (user?.disabledAt || (user && user.parishId !== invitation.parishId)) return null;

    await lockParishForRoleChange(tx, invitation.parishId);

    const claimed = await tx.invitation.updateMany({
      where: { id: invitation.id, status: "PENDING", expiresAt: { gt: now } },
      data: { status: "ACCEPTED", acceptedAt: now },
    });
    if (claimed.count !== 1) return null;

    if (!user) {
      user = await tx.user.create({
        data: {
          parishId: invitation.parishId,
          email: profile.email,
          name: profile.name,
          emailVerifiedAt: profile.emailVerified ? now : null,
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
    await tx.authIdentity.create({
      data: { userId: user.id, provider: profile.provider, providerAccountId: profile.providerAccountId },
    });
    await tx.auditEvent.create({
      data: {
        parishId: user.parishId,
        actorUserId: user.id,
        action: "INVITATION_ACCEPTED_WITH_OAUTH",
        entityType: "Invitation",
        entityId: invitation.id,
        metadata: { role: invitation.role, provider: profile.provider },
      },
    });

    return { id: user.id, parishId: user.parishId, sessionVersion: user.sessionVersion, name: user.name, email: user.email };
    });
  } catch (error) {
    if (error instanceof InvitationAuthorityExpiredError) {
      if (staleInvitation.value) {
        await prisma.$transaction([
          prisma.invitation.updateMany({ where: { id: staleInvitation.value.id, status: "PENDING" }, data: { status: "REVOKED" } }),
          prisma.auditEvent.create({
            data: {
              parishId: staleInvitation.value.parishId,
              action: "INVITATION_REVOKED_STALE_CHAIRMAN",
              entityType: "Invitation",
              entityId: staleInvitation.value.id,
            },
          }),
        ]);
      }
      return null;
    }
    throw error;
  }
}

export async function findLinkedOAuthUser(profile: OAuthProfile): Promise<OAuthUser | null> {
  const identity = await prisma.authIdentity.findUnique({
    where: { provider_providerAccountId: { provider: profile.provider, providerAccountId: profile.providerAccountId } },
    include: { user: { include: { assignments: { where: { endedAt: null }, select: { role: true } } } } },
  });
  if (!identity || identity.user.disabledAt || identity.user.assignments.length === 0) return null;

  return { id: identity.user.id, parishId: identity.user.parishId, sessionVersion: identity.user.sessionVersion, name: identity.user.name, email: identity.user.email };
}

export async function linkOAuthIdentity(userId: string, profile: OAuthProfile): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { assignments: { where: { endedAt: null }, select: { role: true } } },
  });
  if (!user || user.disabledAt || user.assignments.length === 0) throw new Error("Account is not active");
  if (user.email.toLowerCase() !== profile.email) throw new Error("Provider email must match the signed-in account email");
  if (profile.provider === "GOOGLE" && !profile.emailVerified) throw new Error("A verified Google email is required");

  await prisma.$transaction(async (tx) => {
    const existing = await tx.authIdentity.findUnique({
      where: { provider_providerAccountId: { provider: profile.provider, providerAccountId: profile.providerAccountId } },
    });
    if (existing) {
      if (existing.userId === user.id) return;
      throw new Error("This social account is linked to another account");
    }

    await tx.authIdentity.create({
      data: { userId: user.id, provider: profile.provider, providerAccountId: profile.providerAccountId },
    });
    await tx.auditEvent.create({
      data: {
        parishId: user.parishId,
        actorUserId: user.id,
        action: "OAUTH_IDENTITY_LINKED",
        entityType: "AuthIdentity",
        entityId: `${profile.provider}:${profile.providerAccountId}`,
        metadata: { provider: profile.provider },
      },
    });
  });
}

async function hasActiveRole(tx: Prisma.TransactionClient, userId: string, parishId: string): Promise<boolean> {
  return (await tx.roleAssignment.count({ where: { userId, parishId, endedAt: null } })) > 0;
}

