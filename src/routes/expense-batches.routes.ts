import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { requireAuth, requireRole } from "../middleware/auth.middleware.js";
import {
  batchDetailsInclude,
  createExpenseBatch,
  deletePendingExpenseBatch,
  markExpenseBatchPaid,
  recordExpenseBatchApproval,
} from "../services/expense-batch.service.js";

const router = Router();
const decimalPattern = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/;
const expenseSchema = z.object({
  expenseDate: z.iso.date(),
  category: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(2000),
  payee: z.string().trim().min(1).max(200),
  amount: z.string().regex(decimalPattern, "Enter an NGN amount with up to two decimal places").refine((amount) => Number(amount) > 0, "Amount must be greater than zero"),
}).strict();
const batchSchema = z.object({ expenses: z.array(expenseSchema).min(1).max(100) }).strict();
const approvalSchema = z.object({ decision: z.enum(["APPROVED", "REJECTED"]), role: z.enum(["CHAIRMAN", "MINISTER"]).optional() }).strict();
const listSchema = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
}).strict().superRefine((value, ctx) => {
  if (value.from && value.to && value.from > value.to) {
    ctx.addIssue({ code: "custom", path: ["from"], message: "The from date must not be after the to date" });
  }
});

router.use(requireAuth);

router.get("/", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) return validationError(res, parsed.error);

  const expenseDate: { gte?: Date; lt?: Date } = {};
  if (parsed.data.from) expenseDate.gte = toDate(parsed.data.from);
  if (parsed.data.to) {
    const end = toDate(parsed.data.to);
    end.setUTCDate(end.getUTCDate() + 1);
    expenseDate.lt = end;
  }
  const where = {
    parishId: auth.parishId,
    ...(Object.keys(expenseDate).length > 0 ? { expenses: { some: { expenseDate } } } : {}),
  };
  const [batches, total] = await Promise.all([
    prisma.expenseBatch.findMany({
      where,
      include: batchDetailsInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: parsed.data.limit,
      skip: parsed.data.offset,
    }),
    prisma.expenseBatch.count({ where }),
  ]);
  res.status(200).json({ batches, page: { limit: parsed.data.limit, offset: parsed.data.offset, total } });
});

router.get("/:id", async (req: Request<{ id: string }>, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const batch = await prisma.expenseBatch.findFirst({
    where: { id: req.params.id, parishId: auth.parishId },
    include: batchDetailsInclude,
  });
  if (!batch) return res.status(404).json({ error: { code: "EXPENSE_BATCH_NOT_FOUND", message: "Expense batch not found" } });
  res.status(200).json({ batch });
});

router.post("/", requireRole("TREASURER"), async (req: Request, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = batchSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error);
  const result = await createExpenseBatch({ parishId: auth.parishId, actorUserId: auth.userId, expenses: parsed.data.expenses });
  res.status(201).json({ batch: { ...result.batch, expenses: result.expenses } });
});

router.delete("/:id", requireRole("TREASURER"), async (req: Request<{ id: string }>, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const result = await deletePendingExpenseBatch({ parishId: auth.parishId, actorUserId: auth.userId, batchId: req.params.id });
  if (result.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_BATCH_NOT_FOUND", message: "Expense batch not found" } });
  if (result.kind === "locked") return res.status(409).json({ error: { code: "EXPENSE_BATCH_LOCKED", message: "A batch cannot be deleted after either approver has acted" } });
  res.status(200).json({ deleted: true, expenseCount: result.expenseCount });
});

router.post("/:id/approvals", async (req: Request<{ id: string }>, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const availableRoles = auth.roles.filter((role): role is "CHAIRMAN" | "MINISTER" => role === "CHAIRMAN" || role === "MINISTER");
  if (availableRoles.length === 0) return res.status(403).json({ error: { code: "FORBIDDEN", message: "Only the Chairman or Minister can approve expense batches" } });
  const parsed = approvalSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error);
  const role = parsed.data.role ?? (availableRoles.length === 1 ? availableRoles[0] : undefined);
  if (!role) return res.status(400).json({ error: { code: "APPROVAL_ROLE_REQUIRED", message: "Choose whether you are acting as Chairman or Minister" } });
  if (!availableRoles.includes(role)) return res.status(403).json({ error: { code: "FORBIDDEN", message: "You do not hold the selected approving role" } });

  const result = await recordExpenseBatchApproval({
    parishId: auth.parishId,
    batchId: req.params.id,
    actorUserId: auth.userId,
    role,
    decision: parsed.data.decision,
  });
  if (result.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_BATCH_NOT_FOUND", message: "Expense batch not found" } });
  if (result.kind === "not-pending") return res.status(409).json({ error: { code: "EXPENSE_BATCH_NOT_PENDING", message: "This batch is no longer awaiting approval" } });
  if (result.kind === "already-acted") return res.status(409).json({ error: { code: "APPROVAL_ALREADY_RECORDED", message: "Your role has already acted on this batch" } });
  if (result.kind === "empty") return res.status(409).json({ error: { code: "EMPTY_EXPENSE_BATCH", message: "An empty expense batch cannot be approved" } });
  res.status(200).json({ batch: result.batch });
});

router.post("/:id/paid", requireRole("TREASURER"), async (req: Request<{ id: string }>, res: Response) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const result = await markExpenseBatchPaid({ parishId: auth.parishId, batchId: req.params.id, actorUserId: auth.userId });
  if (result.kind === "not-found") return res.status(404).json({ error: { code: "EXPENSE_BATCH_NOT_FOUND", message: "Expense batch not found" } });
  if (result.kind === "not-approved") return res.status(409).json({ error: { code: "EXPENSE_BATCH_NOT_APPROVED", message: "Both the Chairman and Minister must approve every expense in the batch before payment" } });
  res.status(200).json({ batch: result.batch });
});

function validationError(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Expense batch details are invalid", details: z.flattenError(error) } });
}

function toDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export { router as expenseBatchesRouter };
