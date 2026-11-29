import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { Prisma } from "../../generated/prisma/client.js";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { resolveCourtIncomeCategory, COURT_INCOME_CATEGORIES } from "../services/court-categories.js";
import { createD1Docx, createD1Pdf, createD2Docx, createD2Pdf, type CourtReturnData } from "../services/court-returns.service.js";

const router = Router();
const querySchema = z.object({
  sunday: z.iso.date(),
  financialSecretaryName: z.string().trim().max(120).optional().default(""),
}).strict().superRefine((value, ctx) => {
  if (new Date(`${value.sunday}T12:00:00Z`).getUTCDay() !== 0) {
    ctx.addIssue({ code: "custom", path: ["sunday"], message: "Select a Sunday collection date" });
  }
});

router.use(requireAuth);

router.get("/d1.pdf", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const data = await resolveCourtReturnData(req.query, auth.parishId);
  if (!data) return;
  sendPdf(res, createD1Pdf(data), `D1-${data.weekNumber}-${data.sunday.slice(0, 4)}.pdf`);
});

router.get("/d2.pdf", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const data = await resolveCourtReturnData(req.query, auth.parishId);
  if (!data) return;
  sendPdf(res, createD2Pdf(data), `D2-${data.weekNumber}-${data.sunday.slice(0, 4)}.pdf`);
});

router.get("/d1.docx", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const data = await resolveCourtReturnData(req.query, auth.parishId);
  if (!data) return;
  const document = await createD1Docx(data);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  res.setHeader("Content-Disposition", `attachment; filename="D1-${data.weekNumber}-${data.sunday.slice(0, 4)}.docx"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).send(document);
});

router.get("/d2.docx", async (req, res) => {
  const auth = res.locals.auth;
  if (!auth) return;
  const data = await resolveCourtReturnData(req.query, auth.parishId);
  if (!data) return;
  const document = await createD2Docx(data);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  res.setHeader("Content-Disposition", `attachment; filename="D2-${data.weekNumber}-${data.sunday.slice(0, 4)}.docx"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).send(document);
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof CourtReturnValidationError) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "A Sunday collection date and valid Financial Secretary name are required", details: error.details } });
    return;
  }
  if (error instanceof CourtReturnProfileError) {
    const status = error.code === "PARISH_NOT_FOUND" ? 404 : 409;
    res.status(status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  next(error);
});

async function resolveCourtReturnData(query: unknown, parishId: string): Promise<CourtReturnData> {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) {
    // The handler's response is set by the shared response wrapper below.
    throw new CourtReturnValidationError(z.flattenError(parsed.error));
  }
  const { start, endExclusive } = sundayBounds(parsed.data.sunday);
  const [parish, holders, entries] = await Promise.all([
    prisma.parish.findUnique({
      where: { id: parishId },
      select: { name: true, synodName: true, presbyteryName: true, congregationName: true },
    }),
    prisma.roleAssignment.findMany({
      where: { parishId, endedAt: null },
      select: { role: true, user: { select: { name: true } } },
    }),
    prisma.incomeEntry.findMany({
      where: { parishId, occurredAt: { gte: start, lt: endExclusive } },
      select: { category: true, amount: true },
    }),
  ]);

  if (!parish) throw new CourtReturnProfileError("PARISH_NOT_FOUND", "Parish profile was not found");
  if (!parish.synodName || !parish.presbyteryName || !parish.congregationName) {
    throw new CourtReturnProfileError("COURT_PROFILE_INCOMPLETE", "The Chairman must add the Synod, Presbytery, and Congregation/Preaching Point to the parish profile before generating court returns");
  }

  const officers = {
    chairman: holders.find(({ role }) => role === "CHAIRMAN")?.user.name,
    treasurer: holders.find(({ role }) => role === "TREASURER")?.user.name,
    minister: holders.find(({ role }) => role === "MINISTER")?.user.name,
  };
  if (!officers.chairman || !officers.treasurer || !officers.minister) {
    throw new CourtReturnProfileError("PARISH_ROLES_INCOMPLETE", "Assign the Chairman, Treasurer, and Minister before generating court returns");
  }

  const totals = Object.fromEntries(COURT_INCOME_CATEGORIES.map(({ key }) => [key, new Prisma.Decimal(0)])) as Record<(typeof COURT_INCOME_CATEGORIES)[number]["key"], Prisma.Decimal>;
  for (const entry of entries) {
    const key = resolveCourtIncomeCategory(entry.category);
    if (key) totals[key] = totals[key]!.add(entry.amount);
  }
  const categoryAmounts = Object.fromEntries(Object.entries(totals).map(([key, amount]) => [key, amount.toFixed(2)])) as CourtReturnData["categoryAmounts"];
  const total = Object.values(totals).reduce((sum, amount) => sum.add(amount), new Prisma.Decimal(0));

  return {
    parishName: parish.name,
    synodName: parish.synodName,
    presbyteryName: parish.presbyteryName,
    congregationName: parish.congregationName,
    sunday: parsed.data.sunday,
    weekNumber: isoWeekNumber(parsed.data.sunday),
    generatedAt: new Date(),
    financialSecretaryName: parsed.data.financialSecretaryName,
    officers: { chairman: officers.chairman, treasurer: officers.treasurer, minister: officers.minister },
    categoryAmounts,
    total: total.toFixed(2),
  };
}

function sundayBounds(sunday: string): { start: Date; endExclusive: Date } {
  const start = new Date(`${sunday}T00:00:00+01:00`);
  const nextDate = new Date(`${sunday}T12:00:00Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const nextSunday = `${nextDate.getUTCFullYear()}-${String(nextDate.getUTCMonth() + 1).padStart(2, "0")}-${String(nextDate.getUTCDate()).padStart(2, "0")}`;
  return { start, endExclusive: new Date(`${nextSunday}T00:00:00+01:00`) };
}

function isoWeekNumber(sunday: string): string {
  const date = new Date(`${sunday}T12:00:00Z`);
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `WK ${String(week).padStart(2, "0")}`;
}

function sendPdf(res: import("express").Response, document: PDFKit.PDFDocument, filename: string): void {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  document.pipe(res);
  document.end();
}

class CourtReturnValidationError extends Error {
  constructor(readonly details: unknown) {
    super("The court return date is invalid");
  }
}

class CourtReturnProfileError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export { router as courtReturnsRouter };
