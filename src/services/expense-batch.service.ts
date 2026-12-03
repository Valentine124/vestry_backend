import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../db/prisma.js";

export interface ExpenseBatchEntryInput {
  expenseDate: string;
  category: string;
  description: string;
  payee: string;
  amount: string;
}

export async function createExpenseBatch(input: {
  parishId: string;
  actorUserId: string;
  expenses: ExpenseBatchEntryInput[];
}) {
  return prisma.$transaction(async (tx) => {
    const batch = await tx.expenseBatch.create({
      data: { parishId: input.parishId, createdById: input.actorUserId },
    });
    const expenses = [];
    for (const item of input.expenses) {
      const expense = await tx.expense.create({
        data: {
          parishId: input.parishId,
          batchId: batch.id,
          createdById: input.actorUserId,
          expenseDate: toDate(item.expenseDate),
          category: item.category,
          description: item.description,
          payee: item.payee,
          amount: new Prisma.Decimal(item.amount),
        },
      });
      expenses.push(expense);
      await tx.auditEvent.create({
        data: {
          parishId: input.parishId,
          actorUserId: input.actorUserId,
          action: "EXPENSE_RECORDED",
          entityType: "Expense",
          entityId: expense.id,
          metadata: { batchId: batch.id },
        },
      });
    }
    await tx.auditEvent.create({
      data: {
        parishId: input.parishId,
        actorUserId: input.actorUserId,
        action: "EXPENSE_BATCH_SUBMITTED",
        entityType: "ExpenseBatch",
        entityId: batch.id,
        metadata: { expenseCount: expenses.length, expenseIds: expenses.map(({ id }) => id) },
      },
    });
    return { batch, expenses };
  });
}

export async function recordExpenseBatchApproval(input: {
  parishId: string;
  batchId: string;
  actorUserId: string;
  role: "CHAIRMAN" | "MINISTER";
  decision: "APPROVED" | "REJECTED";
}) {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ExpenseBatch"
      WHERE "id" = ${input.batchId} AND "parishId" = ${input.parishId}
      FOR UPDATE
    `;
    if (locked.length === 0) return { kind: "not-found" as const };

    const batch = await tx.expenseBatch.findFirst({
      where: { id: input.batchId, parishId: input.parishId },
      select: { id: true, status: true },
    });
    if (!batch) return { kind: "not-found" as const };
    if (batch.status !== "PENDING") return { kind: "not-pending" as const };

    const expenses = await tx.expense.findMany({
      where: { batchId: batch.id, parishId: input.parishId },
      select: { id: true, status: true },
      orderBy: { createdAt: "asc" },
    });
    if (expenses.length === 0) return { kind: "empty" as const };
    if (expenses.some(({ status }) => status !== "PENDING")) return { kind: "not-pending" as const };

    const existingDecision = await tx.expenseBatchApproval.findUnique({
      where: { batchId_role: { batchId: batch.id, role: input.role } },
      select: { id: true },
    });
    if (existingDecision) return { kind: "already-acted" as const };

    await tx.expenseBatchApproval.create({
      data: {
        batchId: batch.id,
        approverId: input.actorUserId,
        role: input.role,
        decision: input.decision,
      },
    });

    const otherRole = input.role === "CHAIRMAN" ? "MINISTER" : "CHAIRMAN";
    const otherDecision = await tx.expenseBatchApproval.findUnique({
      where: { batchId_role: { batchId: batch.id, role: otherRole } },
      select: { decision: true },
    });
    const nextStatus = input.decision === "REJECTED"
      ? "REJECTED"
      : otherDecision?.decision === "APPROVED" ? "APPROVED" : "PENDING";

    if (nextStatus !== "PENDING") {
      await tx.expense.updateMany({
        where: { batchId: batch.id, parishId: input.parishId, status: "PENDING" },
        data: { status: nextStatus },
      });
    }
    const updatedBatch = await tx.expenseBatch.update({
      where: { id: batch.id },
      data: { status: nextStatus },
    });
    await tx.auditEvent.create({
      data: {
        parishId: input.parishId,
        actorUserId: input.actorUserId,
        action: input.decision === "APPROVED" ? "EXPENSE_BATCH_APPROVED" : "EXPENSE_BATCH_REJECTED",
        entityType: "ExpenseBatch",
        entityId: batch.id,
        metadata: { role: input.role, decision: input.decision, status: nextStatus, expenseCount: expenses.length },
      },
    });

    const result = await tx.expenseBatch.findUniqueOrThrow({
      where: { id: updatedBatch.id },
      include: batchDetailsInclude,
    });
    return { kind: "saved" as const, batch: result };
  });
}

export async function markExpenseBatchPaid(input: {
  parishId: string;
  batchId: string;
  actorUserId: string;
}) {
  try {
    return await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "ExpenseBatch"
        WHERE "id" = ${input.batchId} AND "parishId" = ${input.parishId}
        FOR UPDATE
      `;
      if (locked.length === 0) return { kind: "not-found" as const };

      const batch = await tx.expenseBatch.findFirst({
        where: { id: input.batchId, parishId: input.parishId },
        select: { id: true, status: true },
      });
      if (!batch) return { kind: "not-found" as const };
      if (batch.status !== "APPROVED") return { kind: "not-approved" as const };

      const expenses = await tx.expense.findMany({
        where: { batchId: batch.id, parishId: input.parishId },
        select: { id: true, status: true },
        orderBy: { createdAt: "asc" },
      });
      if (expenses.length === 0 || expenses.some(({ status }) => status !== "APPROVED")) {
        return { kind: "not-approved" as const };
      }

      const paidAt = new Date();
      const updated = await tx.expense.updateMany({
        where: { batchId: batch.id, parishId: input.parishId, status: "APPROVED" },
        data: { status: "PAID", paidAt, paidById: input.actorUserId },
      });
      if (updated.count !== expenses.length) throw new BatchChangedError();

      await tx.expenseBatch.update({ where: { id: batch.id }, data: { status: "PAID" } });
      await tx.auditEvent.create({
        data: {
          parishId: input.parishId,
          actorUserId: input.actorUserId,
          action: "EXPENSE_BATCH_PAID",
          entityType: "ExpenseBatch",
          entityId: batch.id,
          metadata: { expenseCount: expenses.length, paidAt: paidAt.toISOString() },
        },
      });
      for (const expense of expenses) {
        await tx.auditEvent.create({
          data: {
            parishId: input.parishId,
            actorUserId: input.actorUserId,
            action: "EXPENSE_PAID",
            entityType: "Expense",
            entityId: expense.id,
            metadata: { batchId: batch.id, paidAt: paidAt.toISOString() },
          },
        });
      }

      const result = await tx.expenseBatch.findUniqueOrThrow({
        where: { id: batch.id },
        include: batchDetailsInclude,
      });
      return { kind: "paid" as const, batch: result };
    });
  } catch (error) {
    if (error instanceof BatchChangedError) return { kind: "not-approved" as const };
    throw error;
  }
}

export async function deletePendingExpense(input: { parishId: string; actorUserId: string; expenseId: string }) {
  return prisma.$transaction(async (tx) => {
    const pointer = await tx.expense.findFirst({
      where: { id: input.expenseId, parishId: input.parishId },
      select: { batchId: true },
    });
    if (!pointer) return { kind: "not-found" as const };

    if (pointer.batchId) {
      const lockedBatch = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "ExpenseBatch"
        WHERE "id" = ${pointer.batchId} AND "parishId" = ${input.parishId}
        FOR UPDATE
      `;
      if (lockedBatch.length === 0) return { kind: "not-found" as const };
    }
    const lockedExpense = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Expense"
      WHERE "id" = ${input.expenseId} AND "parishId" = ${input.parishId}
      FOR UPDATE
    `;
    if (lockedExpense.length === 0) return { kind: "not-found" as const };

    const expense = await tx.expense.findFirst({
      where: { id: input.expenseId, parishId: input.parishId },
      select: { id: true, status: true, batchId: true },
    });
    if (!expense) return { kind: "not-found" as const };
    const approvalCount = await tx.expenseApproval.count({ where: { expenseId: expense.id } });
    if (expense.status !== "PENDING" || approvalCount > 0) return { kind: "locked" as const };

    if (expense.batchId) {
      const batch = await tx.expenseBatch.findFirst({
        where: { id: expense.batchId, parishId: input.parishId },
        select: { status: true },
      });
      if (!batch || batch.status !== "PENDING") return { kind: "locked" as const };
      const [batchApprovalCount, otherExpenseCount] = await Promise.all([
        tx.expenseBatchApproval.count({ where: { batchId: expense.batchId } }),
        tx.expense.count({ where: { batchId: expense.batchId, id: { not: expense.id } } }),
      ]);
      if (batchApprovalCount > 0) return { kind: "locked" as const };

      await tx.auditEvent.create({
        data: { parishId: input.parishId, actorUserId: input.actorUserId, action: "EXPENSE_DELETED", entityType: "Expense", entityId: expense.id, metadata: { batchId: expense.batchId } },
      });
      await tx.expense.delete({ where: { id: expense.id } });
      if (otherExpenseCount === 0) {
        await tx.auditEvent.create({
          data: { parishId: input.parishId, actorUserId: input.actorUserId, action: "EXPENSE_BATCH_DELETED", entityType: "ExpenseBatch", entityId: expense.batchId },
        });
        await tx.expenseBatch.delete({ where: { id: expense.batchId } });
      }
      return { kind: "deleted" as const };
    }

    await tx.auditEvent.create({
      data: { parishId: input.parishId, actorUserId: input.actorUserId, action: "EXPENSE_DELETED", entityType: "Expense", entityId: expense.id },
    });
    await tx.expense.delete({ where: { id: expense.id } });
    return { kind: "deleted" as const };
  });
}

export async function deletePendingExpenseBatch(input: { parishId: string; actorUserId: string; batchId: string }) {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ExpenseBatch"
      WHERE "id" = ${input.batchId} AND "parishId" = ${input.parishId}
      FOR UPDATE
    `;
    if (locked.length === 0) return { kind: "not-found" as const };

    const batch = await tx.expenseBatch.findFirst({
      where: { id: input.batchId, parishId: input.parishId },
      select: { id: true, status: true },
    });
    if (!batch) return { kind: "not-found" as const };
    if (batch.status !== "PENDING") return { kind: "locked" as const };

    const approvalCount = await tx.expenseBatchApproval.count({ where: { batchId: batch.id } });
    const expenseIds = await tx.expense.findMany({ where: { batchId: batch.id }, select: { id: true } });
    const rowApprovalCount = expenseIds.length === 0 ? 0 : await tx.expenseApproval.count({ where: { expenseId: { in: expenseIds.map(({ id }) => id) } } });
    if (approvalCount > 0 || rowApprovalCount > 0) return { kind: "locked" as const };

    await tx.auditEvent.create({
      data: {
        parishId: input.parishId,
        actorUserId: input.actorUserId,
        action: "EXPENSE_BATCH_DELETED",
        entityType: "ExpenseBatch",
        entityId: batch.id,
        metadata: { expenseCount: expenseIds.length },
      },
    });
    await tx.expenseBatch.delete({ where: { id: batch.id } });
    return { kind: "deleted" as const, expenseCount: expenseIds.length };
  });
}

export const batchDetailsInclude = {
  approvals: { include: { approver: { select: { id: true, name: true } } }, orderBy: { actedAt: "asc" as const } },
  expenses: {
    orderBy: [{ expenseDate: "asc" as const }, { createdAt: "asc" as const }],
    include: {
      approvals: { include: { approver: { select: { id: true, name: true } } }, orderBy: { actedAt: "asc" as const } },
    },
  },
};

function toDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

class BatchChangedError extends Error {}
