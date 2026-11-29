import { Router } from "express";
import { Prisma } from "../../generated/prisma/client.js";
import type { Response } from "express";
import { z } from "zod";
import sharp from "sharp";
import { prisma } from "../db/prisma.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { getObjectBuffer } from "../services/storage.service.js";
import { createIncomeExpenditurePdf, createJournalPdf } from "../services/report-pdf.service.js";

const router = Router();
const parishTimeZone = "Africa/Lagos";

const reportQuerySchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
}).strict().superRefine((value, ctx) => {
  if (value.from > value.to) {
    ctx.addIssue({ code: "custom", path: ["from"], message: "The from date must not be after the to date" });
  }
});

const journalQuerySchema = reportQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(1000).default(500),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

router.use(requireAuth);

router.get("/income-expenditure", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = reportQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "A valid report period is required", details: z.flattenError(parsed.error) } });
    return;
  }

  const { start, endExclusive } = periodBounds(parsed.data.from, parsed.data.to);
  const report = await prisma.$transaction(async (tx) => {
    const [parish, incomeGroups, expenseGroups] = await Promise.all([
      tx.parish.findUnique({ where: { id: auth.parishId }, select: { currencyCode: true } }),
      tx.incomeEntry.groupBy({
        by: ["category"],
        where: { parishId: auth.parishId, occurredAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
        orderBy: { category: "asc" },
      }),
      tx.expense.groupBy({
        by: ["category"],
        where: { parishId: auth.parishId, status: "PAID", paidAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
        orderBy: { category: "asc" },
      }),
    ]);
    return { parish, incomeGroups, expenseGroups };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  const incomeTotal = report.incomeGroups.reduce((total, group) => total.add(group._sum.amount ?? 0), new Prisma.Decimal(0));
  const expenditureTotal = report.expenseGroups.reduce((total, group) => total.add(group._sum.amount ?? 0), new Prisma.Decimal(0));

  res.status(200).json({
    period: { from: parsed.data.from, to: parsed.data.to, timeZone: parishTimeZone },
    currencyCode: report.parish?.currencyCode ?? "NGN",
    income: {
      categories: report.incomeGroups.map(({ category, _sum }) => ({ category, amount: (_sum.amount ?? new Prisma.Decimal(0)).toFixed(2) })),
      total: incomeTotal.toFixed(2),
    },
    expenditure: {
      categories: report.expenseGroups.map(({ category, _sum }) => ({ category, amount: (_sum.amount ?? new Prisma.Decimal(0)).toFixed(2) })),
      total: expenditureTotal.toFixed(2),
    },
    surplusOrDeficit: incomeTotal.sub(expenditureTotal).toFixed(2),
  });
});

router.get("/income-expenditure.pdf", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = reportQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "A valid report period is required", details: z.flattenError(parsed.error) } });
    return;
  }

  const { start, endExclusive } = periodBounds(parsed.data.from, parsed.data.to);
  const report = await prisma.$transaction(async (tx) => {
    const [parish, incomeGroups, expenseGroups] = await Promise.all([
      tx.parish.findUnique({ where: { id: auth.parishId }, select: { name: true, logoKey: true, currencyCode: true } }),
      tx.incomeEntry.groupBy({
        by: ["category"],
        where: { parishId: auth.parishId, occurredAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
        orderBy: { category: "asc" },
      }),
      tx.expense.groupBy({
        by: ["category"],
        where: { parishId: auth.parishId, status: "PAID", paidAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
        orderBy: { category: "asc" },
      }),
    ]);
    return { parish, incomeGroups, expenseGroups };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  if (!report.parish) {
    res.status(404).json({ error: { code: "PARISH_NOT_FOUND", message: "Parish not found" } });
    return;
  }
  const incomeTotal = report.incomeGroups.reduce((total, group) => total.add(group._sum.amount ?? 0), new Prisma.Decimal(0));
  const expenditureTotal = report.expenseGroups.reduce((total, group) => total.add(group._sum.amount ?? 0), new Prisma.Decimal(0));
  const logo = await loadLogoForPdf(report.parish.logoKey);
  const document = createIncomeExpenditurePdf({
    parishName: report.parish.name,
    ...(logo ? { logo } : {}),
    currencyCode: report.parish.currencyCode,
    period: parsed.data,
    incomeCategories: report.incomeGroups.map(({ category, _sum }) => ({ category, amount: (_sum.amount ?? new Prisma.Decimal(0)).toFixed(2) })),
    expenditureCategories: report.expenseGroups.map(({ category, _sum }) => ({ category, amount: (_sum.amount ?? new Prisma.Decimal(0)).toFixed(2) })),
    incomeTotal: incomeTotal.toFixed(2),
    expenditureTotal: expenditureTotal.toFixed(2),
    surplusOrDeficit: incomeTotal.sub(expenditureTotal).toFixed(2),
  });
  sendPdf(res, document, `income-expenditure-${parsed.data.from}-to-${parsed.data.to}.pdf`);
});

router.get("/journal", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = journalQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "A valid journal period is required", details: z.flattenError(parsed.error) } });
    return;
  }

  const { start, endExclusive } = periodBounds(parsed.data.from, parsed.data.to);
  const journal = await prisma.$transaction(async (tx) => {
    const [lines, income, expenditure, incomeCount, expenseCount, parish] = await Promise.all([
      tx.$queryRaw<Array<{
        id: string;
        date: Date;
        category: string;
        description: string;
        amount: Prisma.Decimal;
        type: string;
      }>>`
        SELECT "id", "occurredAt" AS "date", "category", "description", "amount", "entryType"::text AS "type"
        FROM "IncomeEntry"
        WHERE "parishId" = ${auth.parishId} AND "occurredAt" >= ${start} AND "occurredAt" < ${endExclusive}
        UNION ALL
        SELECT "id", "paidAt" AS "date", "category", "description", ("amount" * -1) AS "amount", 'EXPENSE'::text AS "type"
        FROM "Expense"
        WHERE "parishId" = ${auth.parishId} AND "status" = 'PAID' AND "paidAt" >= ${start} AND "paidAt" < ${endExclusive}
        ORDER BY "date" ASC, "id" ASC
        LIMIT ${parsed.data.limit} OFFSET ${parsed.data.offset}
      `,
      tx.incomeEntry.aggregate({
        where: { parishId: auth.parishId, occurredAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
      }),
      tx.expense.aggregate({
        where: { parishId: auth.parishId, status: "PAID", paidAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
      }),
      tx.incomeEntry.count({ where: { parishId: auth.parishId, occurredAt: { gte: start, lt: endExclusive } } }),
      tx.expense.count({ where: { parishId: auth.parishId, status: "PAID", paidAt: { gte: start, lt: endExclusive } } }),
      tx.parish.findUnique({ where: { id: auth.parishId }, select: { currencyCode: true } }),
    ]);
    return { lines, income, expenditure, total: incomeCount + expenseCount, parish };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  const incomeTotal = journal.income._sum.amount ?? new Prisma.Decimal(0);
  const expenditureTotal = journal.expenditure._sum.amount ?? new Prisma.Decimal(0);

  res.status(200).json({
    period: { from: parsed.data.from, to: parsed.data.to, timeZone: parishTimeZone },
    currencyCode: journal.parish?.currencyCode ?? "NGN",
    lines: journal.lines.map((line) => ({
      id: line.id,
      date: formatParishDate(line.date),
      type: line.type,
      category: line.category,
      description: line.description,
      amount: line.amount.toFixed(2),
    })),
    totals: {
      income: incomeTotal.toFixed(2),
      expenditure: expenditureTotal.toFixed(2),
      netMovement: incomeTotal.sub(expenditureTotal).toFixed(2),
    },
    page: { limit: parsed.data.limit, offset: parsed.data.offset, total: journal.total, hasMore: parsed.data.offset + journal.lines.length < journal.total },
  });
});

router.get("/journal.pdf", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const parsed = reportQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "A valid journal period is required", details: z.flattenError(parsed.error) } });
    return;
  }

  const { start, endExclusive } = periodBounds(parsed.data.from, parsed.data.to);
  const journal = await prisma.$transaction(async (tx) => {
    const [lines, income, expenditure, parish] = await Promise.all([
      tx.$queryRaw<Array<{
        id: string;
        date: Date;
        category: string;
        description: string;
        amount: Prisma.Decimal;
        type: string;
      }>>`
        SELECT "id", "occurredAt" AS "date", "category", "description", "amount", "entryType"::text AS "type"
        FROM "IncomeEntry"
        WHERE "parishId" = ${auth.parishId} AND "occurredAt" >= ${start} AND "occurredAt" < ${endExclusive}
        UNION ALL
        SELECT "id", "paidAt" AS "date", "category", "description", ("amount" * -1) AS "amount", 'EXPENSE'::text AS "type"
        FROM "Expense"
        WHERE "parishId" = ${auth.parishId} AND "status" = 'PAID' AND "paidAt" >= ${start} AND "paidAt" < ${endExclusive}
        ORDER BY "date" ASC, "id" ASC
      `,
      tx.incomeEntry.aggregate({
        where: { parishId: auth.parishId, occurredAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
      }),
      tx.expense.aggregate({
        where: { parishId: auth.parishId, status: "PAID", paidAt: { gte: start, lt: endExclusive } },
        _sum: { amount: true },
      }),
      tx.parish.findUnique({ where: { id: auth.parishId }, select: { name: true, logoKey: true, currencyCode: true } }),
    ]);
    return { lines, income, expenditure, parish };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  if (!journal.parish) {
    res.status(404).json({ error: { code: "PARISH_NOT_FOUND", message: "Parish not found" } });
    return;
  }
  const incomeTotal = journal.income._sum.amount ?? new Prisma.Decimal(0);
  const expenditureTotal = journal.expenditure._sum.amount ?? new Prisma.Decimal(0);
  const logo = await loadLogoForPdf(journal.parish.logoKey);
  const document = createJournalPdf({
    parishName: journal.parish.name,
    ...(logo ? { logo } : {}),
    currencyCode: journal.parish.currencyCode,
    period: parsed.data,
    lines: journal.lines.map((line) => ({
      date: formatParishDate(line.date),
      type: line.type,
      category: line.category,
      description: line.description,
      amount: line.amount.toFixed(2),
    })),
    incomeTotal: incomeTotal.toFixed(2),
    expenditureTotal: expenditureTotal.toFixed(2),
    netMovement: incomeTotal.sub(expenditureTotal).toFixed(2),
  });
  sendPdf(res, document, `journal-${parsed.data.from}-to-${parsed.data.to}.pdf`);
});

async function loadLogoForPdf(logoKey: string | null): Promise<Buffer | undefined> {
  if (!logoKey) return undefined;
  try {
    const image = await getObjectBuffer(logoKey);
    return logoKey.toLowerCase().endsWith(".webp") ? await sharp(image).png().toBuffer() : image;
  } catch (error) {
    console.error("Could not load the parish logo for a report PDF", error);
    return undefined;
  }
}

function sendPdf(res: Response, document: PDFKit.PDFDocument, filename: string): void {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  document.pipe(res);
  document.end();
}

function periodBounds(from: string, to: string): { start: Date; endExclusive: Date } {
  const start = new Date(`${from}T00:00:00+01:00`);
  const nextDay = new Date(`${to}T00:00:00.000Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const endExclusive = new Date(`${nextDay.toISOString().slice(0, 10)}T00:00:00+01:00`);
  return { start, endExclusive };
}

function formatParishDate(value: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: parishTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export { router as reportsRouter };

