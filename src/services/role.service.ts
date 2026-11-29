import type { Prisma, ParishRole } from "../../generated/prisma/client.js";

export class InvitationAuthorityExpiredError extends Error {}

export async function lockParishForRoleChange(tx: Prisma.TransactionClient, parishId: string): Promise<void> {
  await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Parish" WHERE "id" = ${parishId} FOR UPDATE`;
}

export async function assignInvitedRole(
  tx: Prisma.TransactionClient,
  input: { parishId: string; role: ParishRole; invitedById: string; userId: string; invitationId: string },
  now: Date,
): Promise<void> {
  await lockParishForRoleChange(tx, input.parishId);

  const inviterStillChairman = await tx.roleAssignment.findFirst({
    where: { parishId: input.parishId, userId: input.invitedById, role: "CHAIRMAN", endedAt: null },
    select: { id: true },
  });
  if (!inviterStillChairman) throw new InvitationAuthorityExpiredError();

  const current = await tx.roleAssignment.findFirst({
    where: { parishId: input.parishId, role: input.role, endedAt: null },
  });
  if (current?.userId === input.userId) return;

  if (current) {
    await tx.roleAssignment.update({
      where: { id: current.id },
      data: { endedAt: now, changedById: input.invitedById },
    });
    await tx.user.update({
      where: { id: current.userId },
      data: { sessionVersion: { increment: 1 } },
    });
  }

  const assignment = await tx.roleAssignment.create({
    data: {
      parishId: input.parishId,
      userId: input.userId,
      role: input.role,
      changedById: input.invitedById,
    },
  });

  if (current) {
    await tx.auditEvent.create({
      data: {
        parishId: input.parishId,
        actorUserId: input.invitedById,
        action: "ROLE_TRANSFERRED",
        entityType: "RoleAssignment",
        entityId: current.id,
        metadata: { role: input.role, previousUserId: current.userId, newUserId: input.userId, invitationId: input.invitationId },
      },
    });
  } else {
    await tx.auditEvent.create({
      data: {
        parishId: input.parishId,
        actorUserId: input.invitedById,
        action: "ROLE_ASSIGNED",
        entityType: "RoleAssignment",
        entityId: assignment.id,
        metadata: { role: input.role, userId: input.userId },
      },
    });
  }
}

