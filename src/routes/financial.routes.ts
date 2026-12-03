import { Router } from "express";
import type { Request, Response } from "express";
import { Prisma } from "../../generated/prisma/client.js";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { requireAuth, requireRole } from "../middleware/auth.middleware.js";
import { COURT_INCOME_CATEGORIES, resolveCourtIncomeCategory } from "../services/court-categories.js";
import { createExpenseBatch, deletePendingExpense, markExpenseBatchPaid, recordExpenseBatchApproval } from "../services/expense-batch.service.js";

const router = Router();
const decimalPattern = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const signedDecimalPattern = /^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const isoDate = z.iso.date();
const positiveAmount = z.string()
  .regex(decimalPattern, "Enter an NGN amount with up to two decimal places")
  .refine((amount) => decimalPattern.test(amount) && new Prisma.Decimal(amount).isPositive(), "Amount must be greater than zero");

const entrySchema = z.object({
  occurredAt: isoDate,
  category: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(2000),
  amount: positiveAmount,
}).strict();

const correctionSchema = z.object({
  entryType: z.enum(["REVERSAL", "ADJUSTMENT"]),
  occurredAt: isoDate,
  description: z.string().trim().min(1).max(2000),
  amount: z.string().regex(signedDecimalPattern, "Enter a signed NGN amount with up to two decimal places"),
}).strict().superRefine((value, ctx) => {
  if (!signedDecimalPattern.test(value.amount)) return;
  const amount = new Prisma.Decimal(value.amount);
  if (amount.isZero()) ctx.addIssue({ code: "custom", path: ["amount"], message: "Correction amount cannot be zero" });
  if (value.entryType === "REVERSAL" && !amount.isNegative()) {
    ctx.addIssue({ code: "custom", path: ["amount"], message: "A reversal amount must be negative" });
  }
});

const expenseSchema = z.object({
  expenseDate: isoDate,
  category: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(2000),
  payee: z.string().trim().min(1).max(200),
  amount: positiveAmount,
}).strict();

const listSchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
}).strict().superRefine((value, ctx) => {
  if (value.from && value.to && value.from > value.to) {
    ctx.addIssue({ code: "custom", path: ["from"], message: "The from date must not be after the to date" });
  }
});

const approvalSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  role: z.enum(["CHAIRMAN", "MINISTER"]).optional(),
}).strict();

router.use(requireAuth);

router.get("/income/categories", async (_req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const existing = await prisma.incomeEntry.findMany({
    where: { parishId: auth.parishId },
    distinct: ["category"],
    select: { category: true },
    orderBy: { category: "asc" },
  });
  const customCategories = existing
    .map(({ category }) => category)
    .filter((category) => resolveCourtIncomeCategory(category) === null);
  res.status(200).json({ standardCategories: COURT_INCOME_CATEGORIES, customCategories });
});

router.get("/income", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const where = { parishId: auth.parishId, ...dateWhere(parsed.data.from, parsed.data.to, "occurredAt") };
  const [entries, total] = await Promise.all([
    prisma.incomeEntry.findMany({ where, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], take: parsed.data.limit, skip: parsed.data.offset }),
    prisma.incomeEntry.count({ where }),
  ]);
  res.status(200).json({ entries, page: { limit: parsed.data.limit, offset: parsed.data.offset, total } });
});

router.post("/income", requireRole("TREASURER"), async (req: Request, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = entrySchema.safeParse(req.body);
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const created = await prisma.$transaction(async (tx) => {
    const entry = await tx.incomeEntry.create({
      data: {
        parishId: auth.parishId,
        recordedById: auth.userId,
        occurredAt: toDate(parsed.data.occurredAt),
        category: parsed.data.category,
        description: parsed.data.description,
        amount: new Prisma.Decimal(parsed.data.amount),
        entryType: "INCOME",
      },
    });
    await tx.auditEvent.create({
      data: { parishId: auth.parishId, actorUserId: auth.userId, action: "INCOME_RECORDED", entityType: "IncomeEntry", entityId: entry.id },
    });
    return entry;
  });

  res.status(201).json({ entry: created });
});

router.post("/income/:id/corrections", requireRole("TREASURER"), async (req: Request<{ id: string }>, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = correctionSchema.safeParse(req.body);
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const correctionAmount = new Prisma.Decimal(parsed.data.amount);
  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "IncomeEntry"
      WHERE "id" = ${req.params["id"]} AND "parishId" = ${auth.parishId}
      FOR UPDATE
    `;
    if (locked.length === 0) return { kind: "not-found" as const };

    const original = await tx.incomeEntry.findUnique({ where: { id: req.params["id"] } });
    if (!original || original.entryType !== "INCOME") return { kind: "not-correctable" as const };

    const totals = await tx.incomeEntry.aggregate({
      where: { correctionOfId: original.id },
      _sum: { amount: true },
    });
    const remaining = original.amount.add(totals._sum.amount ?? 0).add(correctionAmount);
    if (remaining.isNegative()) return { kind: "exceeds-balance" as const };

    const correction = await tx.incomeEntry.create({
      data: {
        parishId: auth.parishId,
        recordedById: auth.userId,
        correctionOfId: original.id,
        entryType: parsed.data.entryType,
        occurredAt: toDate(parsed.data.occurredAt),
        category: original.category,
        description: parsed.data.description,
        amount: correctionAmount,
      },
    });
    await tx.auditEvent.create({
      data: {
        parishId: auth.parishId,
        actorUserId: auth.userId,
        action: parsed.data.entryType === "REVERSAL" ? "INCOME_REVERSED" : "INCOME_ADJUSTED",
        entityType: "IncomeEntry",
        entityId: correction.id,
        metadata: { correctionOfId: original.id },
      },
    });
    return { kind: "created" as const, correction };
  });

  if (result.kind === "not-found") return res.status(404).json({ error: { code: "INCOME_NOT_FOUND", message: "Income entry not found" } });
  if (result.kind === "not-correctable") return res.status(409).json({ error: { code: "INVALID_CORRECTION_TARGET", message: "Corrections must refer to an original income entry" } });
  if (result.kind === "exceeds-balance") return res.status(409).json({ error: { code: "CORRECTION_EXCEEDS_BALANCE", message: "The correction would make the income balance negative" } });
  res.status(201).json({ entry: result.correction });
});

router.get("/expenses", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const where = { parishId: auth.parishId, ...dateWhere(parsed.data.from, parsed.data.to, "expenseDate") };
  const [expenses, total] = await Promise.all([
    prisma.expense.findMany({
      where,
      include: {
        batch: { select: { id: true, status: true, approvals: { select: { role: true, decision: true, actedAt: true } } } },
        approvals: {
          include: { approver: { select: { id: true, name: true } } },
          orderBy: { actedAt: "asc" },
        },
      },
      orderBy: [{ expenseDate: "desc" }, { id: "desc" }],
      take: parsed.data.limit,
      skip: parsed.data.offset,
    }),
    prisma.expense.count({ where }),
  ]);
  res.status(200).json({ expenses, page: { limit: parsed.data.limit, offset: parsed.data.offset, total } });
});

router.post("/expenses", requireRole("TREASURER"), async (req: Request, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = expenseSchema.safeParse(req.body);
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const created = await createExpenseBatch({ parishId: auth.parishId, actorUserId: auth.userId, expenses: [parsed.data] });
  res.status(201).json({ expense: created.expenses[0], batchId: created.batch.id, batchStatus: created.batch.status });
});

router.delete("/expenses/:id", requireRole("TREASURER"), async (req: Request<{ id: string }>, res) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const result = await deletePendingExpense({ parishId: auth.parishId, actorUserId: auth.userId, expenseId: req.params["id"] });

  if (result.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_NOT_FOUND", message: "Expense not found" } });
  if (result.kind === "locked") return res.status(409).json({ error: { code: "EXPENSE_LOCKED", message: "An expense cannot be deleted after either approver has acted" } });
  res.status(204).end();
});

router.post("/expenses/:id/approvals", async (req: Request<{ id: string }>, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const availableRoles = auth.roles.filter((candidate): candidate is "CHAIRMAN" | "MINISTER" => candidate === "CHAIRMAN" || candidate === "MINISTER");
  if (availableRoles.length === 0) return res.status(403).json({ error: { code: "FORBIDDEN", message: "Only the chairman or minister can approve expenses" } });
  const parsed = approvalSchema.safeParse(req.body);
  if (!parsed.success) return sendValidationError(res, parsed.error);
  const approvalRole = parsed.data.role ?? (availableRoles.length === 1 ? availableRoles[0] : undefined);
  if (!approvalRole) return res.status(400).json({ error: { code: "APPROVAL_ROLE_REQUIRED", message: "Choose whether you are approving as chairman or minister" } });
  if (!availableRoles.includes(approvalRole)) return res.status(403).json({ error: { code: "FORBIDDEN", message: "You do not hold the selected approving role" } });

  const expenseBatch = await prisma.expense.findFirst({ where: { id: req.params["id"], parishId: auth.parishId }, select: { batchId: true } });
  if (!expenseBatch) return res.status(404).json({ error: { code: "EXPENSE_NOT_FOUND", message: "Expense not found" } });
  if (expenseBatch.batchId) {
    const batchResult = await recordExpenseBatchApproval({
      parishId: auth.parishId,
      batchId: expenseBatch.batchId,
      actorUserId: auth.userId,
      role: approvalRole,
      decision: parsed.data.decision,
    });
    if (batchResult.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_BATCH_NOT_FOUND", message: "Expense batch not found" } });
    if (batchResult.kind === "not-pending") return res.status(409).json({ error: { code: "EXPENSE_BATCH_NOT_PENDING", message: "This batch is no longer awaiting approval" } });
    if (batchResult.kind === "already-acted") return res.status(409).json({ error: { code: "APPROVAL_ALREADY_RECORDED", message: "Your role has already acted on this batch" } });
    if (batchResult.kind === "empty") return res.status(409).json({ error: { code: "EMPTY_EXPENSE_BATCH", message: "An empty expense batch cannot be approved" } });
    return res.status(200).json({ batch: batchResult.batch });
  }

  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Expense"
      WHERE "id" = ${req.params["id"]} AND "parishId" = ${auth.parishId}
      FOR UPDATE
    `;
    if (locked.length === 0) return { kind: "not-found" as const };
    const expense = await tx.expense.findUnique({ where: { id: req.params["id"] } });
    if (!expense) return { kind: "not-found" as const };
    if (expense.status !== "PENDING") return { kind: "not-pending" as const };
    const alreadyActed = await tx.expenseApproval.findUnique({
      where: { expenseId_role: { expenseId: expense.id, role: approvalRole } },
      select: { id: true },
    });
    if (alreadyActed) return { kind: "already-acted" as const };

    await tx.expenseApproval.create({
      data: { expenseId: expense.id, approverId: auth.userId, role: approvalRole, decision: parsed.data.decision },
    });
    const approvals = await tx.expenseApproval.findMany({ where: { expenseId: expense.id }, select: { role: true, decision: true } });
    const rejected = approvals.some(({ decision }) => decision === "REJECTED");
    const fullyApproved = approvals.length === 2 && approvals.every(({ decision }) => decision === "APPROVED");
    const status = rejected ? "REJECTED" : fullyApproved ? "APPROVED" : "PENDING";
    const updated = await tx.expense.update({ where: { id: expense.id }, data: { status } });
    await tx.auditEvent.create({
      data: {
        parishId: auth.parishId,
        actorUserId: auth.userId,
        action: parsed.data.decision === "APPROVED" ? "EXPENSE_APPROVED" : "EXPENSE_REJECTED",
        entityType: "Expense",
        entityId: expense.id,
        metadata: { role: approvalRole, status },
      },
    });
    return { kind: "saved" as const, expense: updated, approvals };
  });

  if (result.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_NOT_FOUND", message: "Expense not found" } });
  if (result.kind === "not-pending") return res.status(409).json({ error: { code: "EXPENSE_NOT_PENDING", message: "This expense is no longer awaiting approval" } });
  if (result.kind === "already-acted") return res.status(409).json({ error: { code: "APPROVAL_ALREADY_RECORDED", message: "Your role has already acted on this expense" } });
  res.status(200).json({ expense: result.expense, approvals: result.approvals });
});

router.post("/expenses/:id/paid", requireRole("TREASURER"), async (req: Request<{ id: string }>, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;

  const expenseBatch = await prisma.expense.findFirst({ where: { id: req.params["id"], parishId: auth.parishId }, select: { batchId: true } });
  if (!expenseBatch) return res.status(404).json({ error: { code: "EXPENSE_NOT_FOUND", message: "Expense not found" } });
  if (expenseBatch.batchId) {
    const batchResult = await markExpenseBatchPaid({ parishId: auth.parishId, batchId: expenseBatch.batchId, actorUserId: auth.userId });
    if (batchResult.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_BATCH_NOT_FOUND", message: "Expense batch not found" } });
    if (batchResult.kind === "not-approved") return res.status(409).json({ error: { code: "EXPENSE_BATCH_NOT_APPROVED", message: "Both the chairman and minister must approve the full batch before payment" } });
    return res.status(200).json({ batch: batchResult.batch });
  }

  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Expense"
      WHERE "id" = ${req.params["id"]} AND "parishId" = ${auth.parishId}
      FOR UPDATE
    `;
    if (locked.length === 0) return { kind: "not-found" as const };
    const expense = await tx.expense.findUnique({ where: { id: req.params["id"] } });
    if (!expense) return { kind: "not-found" as const };
    if (expense.status !== "APPROVED") return { kind: "not-approved" as const };

    const approvals = await tx.expenseApproval.findMany({ where: { expenseId: expense.id }, select: { role: true, decision: true } });
    if (approvals.length !== 2 || approvals.some(({ decision }) => decision !== "APPROVED")) return { kind: "not-approved" as const };

    const paidAt = new Date();
    const updated = await tx.expense.update({
      where: { id: expense.id },
      data: { status: "PAID", paidAt, paidById: auth.userId },
    });
    await tx.auditEvent.create({
      data: { parishId: auth.parishId, actorUserId: auth.userId, action: "EXPENSE_PAID", entityType: "Expense", entityId: expense.id },
    });
    return { kind: "paid" as const, expense: updated };
  });

  if (result.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_NOT_FOUND", message: "Expense not found" } });
  if (result.kind === "not-approved") return res.status(409).json({ error: { code: "EXPENSE_NOT_APPROVED", message: "Both the chairman and minister must approve the expense before payment" } });
  res.status(200).json({ expense: result.expense });
});

function dateWhere(from: string | undefined, to: string | undefined, field: "occurredAt" | "expenseDate") {
  const dateFilter: { gte?: Date; lt?: Date } = {};
  if (from) dateFilter.gte = toDate(from);
  if (to) {
    const end = toDate(to);
    end.setUTCDate(end.getUTCDate() + 1);
    dateFilter.lt = end;
  }
  return Object.keys(dateFilter).length > 0 ? { [field]: dateFilter } : {};
}

function toDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function sendValidationError(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "The financial entry details are invalid", details: z.flattenError(error) } });
}

export { router as financialRouter };

