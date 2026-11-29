import PDFDocument from "pdfkit";
import {
  AlignmentType,
  BorderStyle,
  Document,
  PageBreak,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from "docx";
import type { CourtIncomeCategoryKey } from "./court-categories.js";

export interface CourtReturnData {
  parishName: string;
  synodName: string;
  presbyteryName: string;
  congregationName: string;
  sunday: string;
  weekNumber: string;
  generatedAt: Date;
  financialSecretaryName: string;
  officers: { chairman: string; treasurer: string; minister: string };
  categoryAmounts: Record<CourtIncomeCategoryKey, string>;
  total: string;
}

const d1Rows: Array<{ label: string; category?: CourtIncomeCategoryKey }> = [
  { label: "PLATE", category: "PLATE_OFFERING" },
  { label: "FREEWILL", category: "FREEWILL_OFFERING" },
  { label: "TITHES", category: "TITHE" },
  { label: "SPECIAL THANKSGIVING", category: "SPECIAL_THANKSGIVING" },
  { label: "MID-WEEK SERVICE", category: "MIDWEEK_SERVICE" },
  { label: "HARVEST" },
  { label: "SUNDAY SCHOOL SERVICE", category: "SUNDAY_SCHOOL" },
  { label: "LAUNCHING" },
  { label: "APPEALS" },
  { label: "MARRIAGE" },
  { label: "MEMORIALS SERVICE" },
  { label: "ANNIVERSARY" },
  { label: "DONATIONS" },
  { label: "OTHERS", category: "OTHERS" },
];

const d2Courts = [
  { label: "GENERAL ASSEMBLY", shortLabel: "GA", percentage: 15 },
  { label: "SYNOD", shortLabel: "SYNOD", percentage: 9 },
  { label: "PRESBYTERY", shortLabel: "PRESBYTERY", percentage: 6 },
] as const;

const border = { style: BorderStyle.SINGLE, size: 4, color: "222222" };
const tableBorders = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };

export function createD1Pdf(data: CourtReturnData): PDFKit.PDFDocument {
  const doc = new PDFDocument({ size: "LETTER", margins: { top: 28, bottom: 25, left: 32, right: 32 }, info: { Title: "Form D1 Weekly Financial Return", Creator: "Vestry" } });
  const x = 32;
  const width = 548;
  let y = 24;
  pdfText(doc, "FORM D 1", x, y, width, 11, true, "right"); y += 20;
  pdfText(doc, "THE PRESBYTERIAN CHURCH OF NIGERIA GENERAL ASSEMBLY, FINANCE BOARD", x, y, width, 10, true, "center"); y += 15;
  pdfText(doc, "WEEKLY FINANCIAL RETURNS FROM CONGREGATIONS/PREACHING POINTS", x, y, width, 9, true, "center"); y += 24;
  pdfText(doc, `SYNOD  ${data.synodName.toUpperCase()}     PRESBYTERY  ${data.presbyteryName.toUpperCase()}`, x, y, width, 8, true); y += 17;
  pdfText(doc, `PARISH  ${data.parishName.toUpperCase()}     CONGREGATION/PREACHING POINT  ${data.congregationName.toUpperCase()}`, x, y, width, 8, true); y += 18;
  pdfText(doc, `DETAILS OF COLLECTIONS FROM SUNDAY  ${formatDate(data.sunday)}     OF WEEK NO  ${data.weekNumber}`, x, y, width, 8, true); y += 16;

  const columns = [300, 116, 132];
  let cellX = x;
  for (const [index, heading] of ["OFFERINGS", "AMOUNT", "REMARKS"].entries()) {
    pdfCell(doc, cellX, y, columns[index]!, 22, heading, { bold: true, align: index === 1 ? "center" : "left", fill: "E8E8E8", fontSize: 8 });
    cellX += columns[index]!;
  }
  y += 22;
  for (const row of d1Rows) {
    cellX = x;
    const amount = row.category ? data.categoryAmounts[row.category] : "0.00";
    const shownAmount = amount === "0.00" ? "-" : `₦ ${formatMoney(amount)}`;
    pdfCell(doc, cellX, y, columns[0]!, 20, row.label, { fontSize: 8 }); cellX += columns[0]!;
    pdfCell(doc, cellX, y, columns[1]!, 20, row.category ? shownAmount : "-", { align: "right", fontSize: 8 }); cellX += columns[1]!;
    pdfCell(doc, cellX, y, columns[2]!, 20, "", { fontSize: 8 });
    y += 20;
  }
  pdfText(doc, `TOTAL  =  ₦ ${formatMoney(data.total)}`, x + 300, y + 3, 248, 18, true, "right");
  y += 28;
  pdfText(doc, `TOTAL COLLECTION (IN WORD)  =  ${amountInWords(data.total)}`, x, y, width, 10, true); y += 34;
  pdfText(doc, `COLLECTOR'S SIGNATURE: __________________________      FINANCIAL SECRETARY: ${data.financialSecretaryName}`, x, y, width, 8); y += 17;
  pdfText(doc, `COLLECTOR'S NAME: ${data.officers.treasurer}     TREASURER: ${data.officers.treasurer}`, x, y, width, 8); y += 21;
  pdfText(doc, "CHAIRMAN PARISH BOARD OR CHURCH MANAGEMENT COMMITTEE:", x, y, width, 8); y += 15;
  pdfText(doc, `NAME: ${data.officers.chairman}`, x, y, width, 8); y += 22;
  pdfText(doc, "AMOUNT RECEIVED BY PARISH TREASURER (IN WORD)", x, y, width, 8, true); y += 15;
  pdfText(doc, amountInWords(data.total), x, y, width, 8); y += 20;
  pdfText(doc, `RECEIPT NO: ___________________________     DATE: ${formatDate(data.sunday)}`, x, y, width, 8); y += 19;
  pdfText(doc, `SIGNATURE: ___________________________     PARISH TREASURER NAME: ${data.officers.treasurer}`, x, y, width, 8);
  return doc;
}

export function createD2Pdf(data: CourtReturnData): PDFKit.PDFDocument {
  const doc = new PDFDocument({ size: "A4", margins: { top: 22, bottom: 20, left: 20, right: 20 }, info: { Title: "Form D2 Summary of Weekly Returns", Creator: "Vestry" } });
  for (const [index, court] of d2Courts.entries()) {
    if (index > 0) doc.addPage();
    drawD2PdfPage(doc, data, court);
  }
  return doc;
}

function drawD2PdfPage(doc: PDFKit.PDFDocument, data: CourtReturnData, court: (typeof d2Courts)[number]): void {
  const x = 20;
  const width = 555.28;
  let y = 20;
  pdfText(doc, "FORM D2", x, y, width, 8, true, "right"); y += 15;
  pdfText(doc, "THE PRESBYTERIAN CHURCH OF NIGERIA", x, y, width, 10, true, "center"); y += 14;
  pdfText(doc, "GENERAL ASSEMBLY, FINANCIAL BOARD", x, y, width, 9, true, "center"); y += 13;
  pdfText(doc, "SECTION ‘A’", x, y, width, 8, true); y += 12;
  pdfText(doc, "SUMMARY OF WEEKLY RETURNS FROM CONGREGATION AND PREACHING POINTS TO THE PARISH", x, y, width, 8, true, "center"); y += 16;
  pdfText(doc, `SYNOD:  ${data.synodName.toUpperCase()}     PRESBYTERY:  ${data.presbyteryName.toUpperCase()}`, x, y, width, 7.5, true); y += 14;
  pdfText(doc, `COLLECTION FOR SUNDAY:  ${formatDate(data.sunday)}     OF WEEK NO.  ${data.weekNumber}`, x, y, width, 7.5, true); y += 15;

  const labels = ["NAME OF CONGREGATION/PREACHING POINT", "PLATE OFFERING", "FREEWILL", "TITHE", "SPECIAL THANKSGIVING", "MID-WEEK SERVICE", "SUNDAY SCHOOL SERVICE", "OTHERS", "TOTAL", "REMARKS"];
  const widths = [95, 49, 48, 38, 59, 51, 59, 42, 59, 55];
  let cellX = x;
  for (const [i, label] of labels.entries()) {
    pdfCell(doc, cellX, y, widths[i]!, 40, label, { bold: true, align: "center", fill: "E8E8E8", fontSize: 5.5 });
    cellX += widths[i]!;
  }
  y += 40;
  const rowValues = [
    data.congregationName.toUpperCase(),
    d2Money(data.categoryAmounts.PLATE_OFFERING),
    d2Money(data.categoryAmounts.FREEWILL_OFFERING),
    d2Money(data.categoryAmounts.TITHE),
    d2Money(data.categoryAmounts.SPECIAL_THANKSGIVING),
    d2Money(data.categoryAmounts.MIDWEEK_SERVICE),
    d2Money(data.categoryAmounts.SUNDAY_SCHOOL),
    d2Money(data.categoryAmounts.OTHERS),
    d2Money(data.total),
    "",
  ];
  cellX = x;
  for (const [i, value] of rowValues.entries()) {
    pdfCell(doc, cellX, y, widths[i]!, 34, value, { align: "center", fontSize: i === 0 ? 5.5 : 6 });
    cellX += widths[i]!;
  }
  y += 44;
  pdfText(doc, `TOTAL COLLECTIONS: CASH: ____________________     CHEQUE: ____________________`, x, y, width, 7.5, true); y += 15;
  pdfText(doc, `AMOUNT IN WORDS: ${amountInWords(data.total)}      PARISH RECEIPTS NO: ____________________`, x, y, width, 7, true); y += 22;

  pdfText(doc, "SECTION ‘B’", x, y, width, 8, true); y += 14;
  pdfText(doc, "DISTRIBUTION OF COLLECTIONS", x, y, width, 8, true); y += 16;
  const contribution = percentageOf(data.total, court.percentage);
  pdfText(doc, `1) AMOUNT DUE TO ${court.label}     ${court.percentage}%     ₦ ${formatMoney(contribution)}`, x, y, width, 8, true); y += 16;
  pdfText(doc, `AMOUNT FORWARD TO ${court.label} (WORD): ${amountInWords(contribution)}`, x, y, width, 7.3, true); y += 32;

  pdfText(doc, `NAME: ${data.officers.treasurer}`, x, y, 255, 8, true);
  pdfText(doc, `NAME: ${data.officers.chairman}`, x + 285, y, 260, 8, true); y += 12;
  pdfText(doc, "(PARISH TREASURER)", x, y, 255, 7, false);
  pdfText(doc, "(CHAIRMAN PARISH BOARD)", x + 285, y, 260, 7, false); y += 13;
  pdfText(doc, "SIGNED: _________________________________", x, y, 255, 7.5);
  pdfText(doc, "SIGNED: _________________________________", x + 285, y, 260, 7.5); y += 14;
  pdfText(doc, `DATE: ${formatDate(data.generatedAt.toISOString().slice(0, 10))}`, x, y, 255, 7.5);
  pdfText(doc, `DATE: ${formatDate(data.generatedAt.toISOString().slice(0, 10))}`, x + 285, y, 260, 7.5); y += 20;

  pdfText(doc, `NAME: ${data.officers.minister}`, x, y, width, 8, true); y += 12;
  pdfText(doc, "(MINISTER IN-CHARGE)", x, y, width, 7); y += 13;
  pdfText(doc, "SIGNED: _________________________________", x, y, 255, 7.5);
  pdfText(doc, `DATE: ${formatDate(data.generatedAt.toISOString().slice(0, 10))}`, x + 285, y, 260, 7.5); y += 21;

  pdfText(doc, "SECTION: ‘C’", x, y, width, 8, true); y += 14;
  pdfText(doc, "ACKNOWLEDGEMENT", x, y, width, 8, true); y += 17;
  pdfText(doc, `TOTAL AMOUNT RECEIVED BY ${court.shortLabel} TREASURER: _______________________________________________`, x, y, width, 7.5); y += 20;
  pdfText(doc, "CASH/CHEQUE (AMOUNT IN WORDS): __________________________________________________________", x, y, width, 7.5); y += 20;
  pdfText(doc, "VIDE RECEIPT NO: _____________________________     DATE: _____________________________", x, y, width, 7.5); y += 22;
  pdfText(doc, `RECEIVED BY: ____________________________________     NAME: _________________________________`, x, y, width, 7.5); y += 12;
  const receiverTitle = court.shortLabel === "GA" ? "(GA TREASURER)" : court.shortLabel === "SYNOD" ? "(SYNOD TREASURER)" : "(PRESBYTERY TREASURER)";
  pdfText(doc, receiverTitle, x, y, width, 7);
}

export async function createD1Docx(data: CourtReturnData): Promise<Buffer> {
  const children: Array<Paragraph | Table> = [
    centered("FORM D 1", 9, true),
    centered("THE PRESBYTERIAN CHURCH OF NIGERIA GENERAL ASSEMBLY, FINANCE BOARD", 10, true),
    centered("WEEKLY FINANCIAL RETURNS FROM CONGREGATIONS/PREACHING POINTS", 9, true),
    paragraph(`SYNOD  ${data.synodName.toUpperCase()}     PRESBYTERY  ${data.presbyteryName.toUpperCase()}`, true),
    paragraph(`PARISH  ${data.parishName.toUpperCase()}     CONGREGATION/PREACHING POINT  ${data.congregationName.toUpperCase()}`, true),
    paragraph(`DETAILS OF COLLECTIONS FROM SUNDAY  ${formatDate(data.sunday)}     OF WEEK NO  ${data.weekNumber}`, true),
    makeTable([[
      "OFFERINGS", "AMOUNT", "REMARKS",
    ], ...d1Rows.map((row) => [row.label, row.category ? `₦ ${formatMoney(data.categoryAmounts[row.category])}` : "-", ""])], [5400, 2500, 3220], 8),
    paragraph(`TOTAL  =  ₦ ${formatMoney(data.total)}`, true, AlignmentType.RIGHT),
    paragraph(`TOTAL COLLECTION (IN WORD)  =  ${amountInWords(data.total)}`, true),
    paragraph(`COLLECTOR'S SIGNATURE: ______________________________     FINANCIAL SECRETARY: ${data.financialSecretaryName}`),
    paragraph(`COLLECTOR'S NAME: ${data.officers.treasurer}     TREASURER: ${data.officers.treasurer}`),
    paragraph("CHAIRMAN PARISH BOARD OR CHURCH MANAGEMENT COMMITTEE:"),
    paragraph(`NAME: ${data.officers.chairman}`),
    paragraph("AMOUNT RECEIVED BY PARISH TREASURER (IN WORD)"),
    paragraph(amountInWords(data.total)),
    paragraph(`RECEIPT NO: __________________________     DATE: ${formatDate(data.sunday)}`),
    paragraph(`SIGNATURE: __________________________     PARISH TREASURER NAME: ${data.officers.treasurer}`),
  ];
  return Packer.toBuffer(new Document({ sections: [{ properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 400, bottom: 400, left: 560, right: 560 } } }, children }] }));
}

export async function createD2Docx(data: CourtReturnData): Promise<Buffer> {
  const children: Array<Paragraph | Table> = [];
  for (const [index, court] of d2Courts.entries()) {
    if (index > 0) children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(...d2DocxPage(data, court));
  }
  return Packer.toBuffer(new Document({ sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 360, bottom: 360, left: 360, right: 360 } } }, children }] }));
}

function d2DocxPage(data: CourtReturnData, court: (typeof d2Courts)[number]): Array<Paragraph | Table> {
  const labels = ["NAME OF CONGREGATION/PREACHING POINT", "PLATE OFFERING", "FREEWILL", "TITHE", "SPECIAL THANKSGIVING", "MID-WEEK SERVICE", "SUNDAY SCHOOL SERVICE", "OTHERS", "TOTAL", "REMARKS"];
  const widths = [2350, 900, 900, 720, 1050, 900, 1050, 720, 1000, 1100];
  const row = [
    data.congregationName.toUpperCase(),
    d2Money(data.categoryAmounts.PLATE_OFFERING),
    d2Money(data.categoryAmounts.FREEWILL_OFFERING),
    d2Money(data.categoryAmounts.TITHE),
    d2Money(data.categoryAmounts.SPECIAL_THANKSGIVING),
    d2Money(data.categoryAmounts.MIDWEEK_SERVICE),
    d2Money(data.categoryAmounts.SUNDAY_SCHOOL),
    d2Money(data.categoryAmounts.OTHERS),
    d2Money(data.total),
    "",
  ];
  const contribution = percentageOf(data.total, court.percentage);
  const signDate = formatDateInLagos(data.generatedAt);
  const receiverTitle = court.shortLabel === "GA" ? "(GA TREASURER)" : court.shortLabel === "SYNOD" ? "(SYNOD TREASURER)" : "(PRESBYTERY TREASURER)";
  return [
    centered("FORM D2", 8, true, AlignmentType.RIGHT),
    centered("THE PRESBYTERIAN CHURCH OF NIGERIA", 10, true),
    centered("GENERAL ASSEMBLY, FINANCIAL BOARD", 9, true),
    paragraph("SECTION ‘A’", true),
    centered("SUMMARY OF WEEKLY RETURNS FROM CONGREGATION AND PREACHING POINTS TO THE PARISH", 8, true),
    paragraph(`SYNOD:  ${data.synodName.toUpperCase()}     PRESBYTERY:  ${data.presbyteryName.toUpperCase()}`, true),
    paragraph(`COLLECTION FOR SUNDAY:  ${formatDate(data.sunday)}     OF WEEK NO.  ${data.weekNumber}`, true),
    makeTable([labels, row], widths, 6),
    paragraph("TOTAL COLLECTIONS: CASH: ____________________     CHEQUE: ____________________", true),
    paragraph(`AMOUNT IN WORDS: ${amountInWords(data.total)}      PARISH RECEIPTS NO: ____________________`, true),
    paragraph("SECTION: ‘B’", true),
    paragraph("DISTRIBUTION OF COLLECTIONS", true),
    paragraph(`1) AMOUNT DUE TO ${court.label}     ${court.percentage}%     ₦ ${formatMoney(contribution)}`, true),
    paragraph(`AMOUNT FORWARD TO ${court.label} (WORD): ${amountInWords(contribution)}`, true),
    makeTable([
      [`NAME: ${data.officers.treasurer}`, `NAME: ${data.officers.chairman}`],
      ["(PARISH TREASURER)", "(CHAIRMAN PARISH BOARD)"],
      ["SIGNED: __________________________", "SIGNED: __________________________"],
      [`DATE: ${signDate}`, `DATE: ${signDate}`],
      [`NAME: ${data.officers.minister}`, ""],
      ["(MINISTER IN-CHARGE)", ""],
      ["SIGNED: __________________________", `DATE: ${signDate}`],
    ], [5550, 5550], 8),
    paragraph("SECTION: ‘C’", true),
    paragraph("ACKNOWLEDGEMENT", true),
    paragraph(`TOTAL AMOUNT RECEIVED BY ${court.shortLabel} TREASURER: _________________________________________________`),
    paragraph("CASH/CHEQUE (AMOUNT IN WORDS): _______________________________________________________________"),
    paragraph("VIDE RECEIPT NO: _____________________________     DATE: _____________________________"),
    paragraph(`RECEIVED BY: ____________________________________     NAME: _________________________________\n${receiverTitle}`),
  ];
}

function makeTable(rows: string[][], columnWidths: number[], fontSize: number): Table {
  return new Table({
    width: { size: columnWidths.reduce((sum, value) => sum + value, 0), type: WidthType.DXA },
    columnWidths,
    layout: TableLayoutType.FIXED,
    borders: tableBorders,
    rows: rows.map((row, rowIndex) => new TableRow({
      children: row.map((value, columnIndex) => new TableCell({
        width: { size: columnWidths[columnIndex] ?? 1000, type: WidthType.DXA },
        margins: { top: 55, bottom: 55, left: 65, right: 65 },
        verticalAlign: VerticalAlign.CENTER,
        ...(rowIndex === 0 ? { shading: { fill: "E8E8E8" } } : {}),
        children: [new Paragraph({
          alignment: rowIndex === 0 ? AlignmentType.CENTER : AlignmentType.LEFT,
          children: [new TextRun({ text: value, bold: rowIndex === 0, size: fontSize * 2, font: "Arial" })],
        })],
      })),
    })),
  });
}

function paragraph(text: string, bold = false, alignment: (typeof AlignmentType)[keyof typeof AlignmentType] = AlignmentType.LEFT): Paragraph {
  return new Paragraph({
    alignment,
    spacing: { before: 30, after: 55 },
    children: [new TextRun({ text, bold, size: 16, font: "Arial" })],
  });
}

function centered(text: string, size: number, bold: boolean, alignment: (typeof AlignmentType)[keyof typeof AlignmentType] = AlignmentType.CENTER): Paragraph {
  return new Paragraph({ alignment, spacing: { before: 20, after: 45 }, children: [new TextRun({ text, bold, size: size * 2, font: "Arial" })] });
}

function pdfText(doc: PDFKit.PDFDocument, text: string, x: number, y: number, width: number, fontSize: number, bold = false, align: "left" | "center" | "right" = "left"): void {
  doc.fillColor("111111").font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(fontSize).text(text, x, y, { width, height: fontSize + 5, align, ellipsis: true });
}

function pdfCell(doc: PDFKit.PDFDocument, x: number, y: number, width: number, height: number, text: string, options: { bold?: boolean; align?: "left" | "center" | "right"; fill?: string; fontSize?: number } = {}): void {
  doc.rect(x, y, width, height).fillAndStroke(options.fill ?? "FFFFFF", "222222");
  doc.fillColor("111111").font(options.bold ? "Helvetica-Bold" : "Helvetica").fontSize(options.fontSize ?? 7.5).text(text, x + 3, y + 3, {
    width: width - 6,
    height: height - 6,
    align: options.align ?? "left",
    ellipsis: true,
  });
}

function d2Money(value: string): string {
  return Number(value) === 0 ? "-" : `₦ ${formatMoney(value)}`;
}

function d1Money(value: string): string {
  return value === "0.00" ? "-" : `₦ ${formatMoney(value)}`;
}

function percentageOf(total: string, percent: number): string {
  const negative = total.startsWith("-");
  const [whole = "0", fraction = "00"] = total.replace(/^-/, "").split(".");
  const amountInKobo = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  const resultInKobo = (amountInKobo * BigInt(percent) + 50n) / 100n;
  return `${negative ? "-" : ""}${resultInKobo / 100n}.${String(resultInKobo % 100n).padStart(2, "0")}`;
}

function formatMoney(value: string): string {
  const [whole = "0", fraction = "00"] = value.split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0")}`;
}

function formatDate(value: string): string {
  const [year, month, day] = value.split("-");
  return `${day}/${month}/${year}`;
}

function formatDateInLagos(value: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("day")}/${part("month")}/${part("year")}`;
}

function amountInWords(value: string): string {
  const negative = value.startsWith("-");
  const [whole = "0", fraction = "00"] = value.replace(/^-/, "").split(".");
  const naira = integerToWords(BigInt(whole));
  const kobo = Number(fraction.padEnd(2, "0"));
  const koboPart = kobo === 0 ? "" : ` ${integerToWords(BigInt(kobo))} kobo`;
  return `${negative ? "Negative " : ""}${capitalize(naira)} naira${koboPart} only`;
}

function integerToWords(value: bigint): string {
  if (value === 0n) return "zero";
  const ones = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  const scales = ["", "thousand", "million", "billion", "trillion", "quadrillion"];
  const underThousand = (number: number): string => {
    const parts: string[] = [];
    if (number >= 100) {
      parts.push(`${ones[Math.floor(number / 100)]} hundred`);
      number %= 100;
    }
    if (number >= 20) {
      const unit = number % 10;
      parts.push(`${tens[Math.floor(number / 10)]}${unit ? `-${ones[unit]}` : ""}`);
    } else if (number > 0) parts.push(ones[number]!);
    return parts.join(" ");
  };
  const parts: string[] = [];
  let rest = value;
  let scale = 0;
  while (rest > 0n) {
    const group = Number(rest % 1000n);
    if (group > 0) parts.unshift(`${underThousand(group)}${scales[scale] ? ` ${scales[scale]}` : ""}`);
    rest /= 1000n;
    scale += 1;
  }
  return parts.join(" ");
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]!.toUpperCase()}${value.slice(1)}`;
}

