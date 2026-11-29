import PDFDocument from "pdfkit";

const colors = {
  navy: "#17324D",
  gold: "#B68A3A",
  ink: "#243447",
  muted: "#64748B",
  line: "#D9E1E8",
  pale: "#F2F6F9",
  white: "#FFFFFF",
  green: "#176B4D",
  red: "#A23B3B",
};

export type ReportPeriod = { from: string; to: string };

export interface PdfReportBrand {
  parishName: string;
  currencyCode: string;
  period: ReportPeriod;
  logo?: Buffer;
}

export interface CategoryAmount {
  category: string;
  amount: string;
}

export interface IncomeExpenditurePdfData extends PdfReportBrand {
  incomeCategories: CategoryAmount[];
  expenditureCategories: CategoryAmount[];
  incomeTotal: string;
  expenditureTotal: string;
  surplusOrDeficit: string;
}

export interface JournalPdfLine {
  date: string;
  type: string;
  category: string;
  description: string;
  amount: string;
}

export interface JournalPdfData extends PdfReportBrand {
  lines: JournalPdfLine[];
  incomeTotal: string;
  expenditureTotal: string;
  netMovement: string;
}

const docOptions = {
  size: "A4" as const,
  margins: { top: 42, bottom: 46, left: 42, right: 42 },
  info: { Creator: "Vestry", Producer: "Vestry" },
};

export function createIncomeExpenditurePdf(data: IncomeExpenditurePdfData): PDFKit.PDFDocument {
  const doc = new PDFDocument(docOptions);
  addPageFooter(doc);
  addReportHeader(doc, data, "Income and Expenditure Account");

  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  addSectionTitle(doc, "Period summary");
  addSummaryCards(doc, [
    { label: "TOTAL INCOME", value: money(data.incomeTotal, data.currencyCode), color: colors.navy },
    { label: "TOTAL EXPENDITURE", value: money(data.expenditureTotal, data.currencyCode), color: colors.navy },
    { label: data.surplusOrDeficit.startsWith("-") ? "DEFICIT" : "SURPLUS", value: money(data.surplusOrDeficit, data.currencyCode), color: data.surplusOrDeficit.startsWith("-") ? colors.red : colors.green },
  ]);

  doc.moveDown(0.7);
  let tableY = addCategoryTable(doc, doc.y, "Income by category", data.incomeCategories, data.currencyCode, data, "Income and Expenditure Account");
  tableY = addCategoryTable(doc, tableY + 18, "Expenditure by category", data.expenditureCategories, data.currencyCode, data, "Income and Expenditure Account");
  doc.y = tableY + 8;

  addStatementNote(doc, "Income includes permanent entries and their signed corrections recorded during the period. Expenditure includes expenses marked paid during the period.");
  return doc;
}

export function createJournalPdf(data: JournalPdfData): PDFKit.PDFDocument {
  const doc = new PDFDocument(docOptions);
  addPageFooter(doc);
  addReportHeader(doc, data, "Journal");

  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  addSummaryCards(doc, [
    { label: "INCOME", value: money(data.incomeTotal, data.currencyCode), color: colors.green },
    { label: "EXPENDITURE", value: money(data.expenditureTotal, data.currencyCode), color: colors.red },
    { label: "NET MOVEMENT", value: money(data.netMovement, data.currencyCode), color: colors.navy },
  ]);
  doc.moveDown(0.7);
  addSectionTitle(doc, "Transaction entries");

  const columns = [
    { label: "Date", width: 61, align: "left" as const },
    { label: "Type", width: 68, align: "left" as const },
    { label: "Category", width: 90, align: "left" as const },
    { label: "Description", width: width - 61 - 68 - 90 - 93, align: "left" as const },
    { label: "Amount (NGN)", width: 93, align: "right" as const },
  ];

  let y = doc.y + 2;
  drawJournalTableHeader(doc, x, y, columns);
  y += 26;

  for (const [index, line] of data.lines.entries()) {
    const fontSize = 8;
    const padding = 6;
    doc.fontSize(fontSize);
    const descriptionHeight = doc.heightOfString(line.description, { width: columns[3]!.width - padding * 2, lineGap: 1 });
    const categoryHeight = doc.heightOfString(line.category, { width: columns[2]!.width - padding * 2, lineGap: 1 });
    const rowHeight = Math.max(24, descriptionHeight + padding * 2, categoryHeight + padding * 2);
    if (y + rowHeight > doc.page.height - doc.page.margins.bottom - 12) {
      doc.addPage();
      addContinuationHeader(doc, data, "Journal");
      y = doc.y + 10;
      drawJournalTableHeader(doc, x, y, columns);
      y += 26;
    }

    let cellX = x;
    const rowValues = [line.date, displayType(line.type), line.category, line.description, money(line.amount, data.currencyCode)];
    for (const [columnIndex, column] of columns.entries()) {
      doc.rect(cellX, y, column.width, rowHeight).fillAndStroke(index % 2 === 0 ? colors.white : colors.pale, colors.line);
      doc.fillColor(colors.ink).font("Helvetica").fontSize(fontSize).text(rowValues[columnIndex] ?? "", cellX + padding, y + padding, {
        width: column.width - padding * 2,
        height: rowHeight - padding * 2,
        align: column.align,
        lineGap: 1,
      });
      cellX += column.width;
    }
    y += rowHeight;
  }

  if (data.lines.length === 0) {
    doc.fillColor(colors.muted).font("Helvetica-Oblique").fontSize(9).text("No transactions were recorded in this period.", x, y + 8);
  }

  doc.y = y + 14;
  addStatementNote(doc, "Income entries and corrections use signed amounts. Paid expenditure is shown as a negative journal movement. This journal shows net movement and does not include an opening balance.");
  return doc;
}

function addReportHeader(doc: PDFKit.PDFDocument, data: PdfReportBrand, title: string): void {
  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  let textX = x;
  if (data.logo) {
    try {
      doc.image(data.logo, x, 39, { fit: [62, 62], align: "center", valign: "center" });
      textX += 78;
    } catch (error) {
      console.warn("Parish logo could not be embedded in the report PDF", error);
    }
  }
  const textWidth = width - (textX - x);
  doc.fillColor(colors.navy).font("Helvetica-Bold").fontSize(17).text(data.parishName, textX, 44, { width: textWidth, height: 24, ellipsis: true });
  doc.fillColor(colors.gold).rect(textX, 73, Math.min(54, textWidth), 2).fill();
  doc.fillColor(colors.ink).font("Helvetica-Bold").fontSize(13).text(title, textX, 83, { width: textWidth, height: 19 });
  doc.fillColor(colors.muted).font("Helvetica").fontSize(8.5).text(`Reporting period  ${data.period.from} to ${data.period.to}  |  Africa/Lagos`, textX, 104, { width: textWidth, height: 16 });
  doc.fillColor(colors.muted).font("Helvetica").fontSize(8).text(`Generated ${new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" }).format(new Date())} WAT`, x, 130, { width, height: 14, align: "right" });
  doc.strokeColor(colors.line).lineWidth(0.8).moveTo(x, 150).lineTo(x + width, 150).stroke();
  doc.y = 166;
}

function addPageFooter(doc: PDFKit.PDFDocument): void {
  let pageNumber = 1;
  const draw = () => {
    const previousY = doc.y;
    const { left, right, bottom } = doc.page.margins;
    const width = doc.page.width - left - right;
    const y = doc.page.height - bottom + 17;
    doc.save().strokeColor(colors.line).lineWidth(0.6).moveTo(left, y - 8).lineTo(left + width, y - 8).stroke();
      doc.fillColor(colors.muted).font("Helvetica").fontSize(8).text("VESTRY  |  Parish financial record", left, y, { width: width - 60, height: 12 });
    doc.fillColor(colors.muted).font("Helvetica").fontSize(8).text(`Page ${pageNumber++}`, left + width - 60, y, { width: 60, height: 12, align: "right" });
    doc.restore();
    doc.y = previousY;
  };
  doc.on("pageAdded", draw);
  draw();
}

function addSectionTitle(doc: PDFKit.PDFDocument, title: string): void {
  doc.fillColor(colors.navy).font("Helvetica-Bold").fontSize(10).text(title.toUpperCase(), { characterSpacing: 0.6 });
  doc.moveDown(0.5);
}

function addSummaryCards(doc: PDFKit.PDFDocument, items: Array<{ label: string; value: string; color: string }>): void {
  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  const gap = 10;
  const cardWidth = (width - gap * (items.length - 1)) / items.length;
  const y = doc.y;
  for (const [index, item] of items.entries()) {
    const cardX = x + index * (cardWidth + gap);
    doc.roundedRect(cardX, y, cardWidth, 56, 4).fillAndStroke(colors.pale, colors.line);
    doc.fillColor(colors.muted).font("Helvetica-Bold").fontSize(7).text(item.label, cardX + 10, y + 10, { width: cardWidth - 20, height: 10, ellipsis: true });
    doc.fillColor(item.color).font("Helvetica-Bold").fontSize(11).text(item.value, cardX + 10, y + 28, { width: cardWidth - 20, height: 16, ellipsis: true });
  }
  doc.y = y + 66;
}

function addCategoryTable(
  doc: PDFKit.PDFDocument,
  startY: number,
  title: string,
  rows: CategoryAmount[],
  currencyCode: string,
  brand: PdfReportBrand,
  reportTitle: string,
): number {
  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  const columnWidths = [width * 0.64, width * 0.36];
  let y = startY;
  const pageBottom = () => doc.page.height - doc.page.margins.bottom - 12;
  const drawHeading = (heading: string) => {
    doc.fillColor(colors.navy).font("Helvetica-Bold").fontSize(9).text(heading, x, y, { width, height: 16 });
    y += 22;
    drawCategoryTableHeader(doc, x, y, columnWidths, currencyCode);
    y += 22;
  };

  if (y + 52 > pageBottom()) {
    doc.addPage();
    addContinuationHeader(doc, brand, reportTitle);
    y = doc.y;
  }
  drawHeading(title);
  const values = rows.length ? rows : [{ category: "No entries", amount: "0.00" }];
  for (const [index, row] of values.entries()) {
    doc.fontSize(8);
    const rowHeight = Math.max(24, doc.heightOfString(row.category, { width: columnWidths[0]! - 12 }) + 12);
    if (y + rowHeight > pageBottom()) {
      doc.addPage();
      addContinuationHeader(doc, brand, reportTitle);
      y = doc.y;
      drawHeading(`${title} (continued)`);
    }
    drawCell(doc, x, y, columnWidths[0]!, rowHeight, row.category, false, "left", index % 2 === 1);
    drawCell(doc, x + columnWidths[0]!, y, columnWidths[1]!, rowHeight, money(row.amount, currencyCode), false, "right", index % 2 === 1);
    y += rowHeight;
  }
  return y;
}

function drawCategoryTableHeader(doc: PDFKit.PDFDocument, x: number, y: number, columnWidths: number[], currencyCode: string): void {
  drawCell(doc, x, y, columnWidths[0]!, 22, "Category", true);
  drawCell(doc, x + columnWidths[0]!, y, columnWidths[1]!, 22, currencyCode, true, "right");
}

function addContinuationHeader(doc: PDFKit.PDFDocument, data: PdfReportBrand, title: string): void {
  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  const y = doc.page.margins.top;
  doc.fillColor(colors.navy).font("Helvetica-Bold").fontSize(10).text(data.parishName, x, y, { width: width * 0.62, height: 14, ellipsis: true });
  doc.fillColor(colors.ink).font("Helvetica-Bold").fontSize(9).text(title, x, y + 16, { width: width * 0.62, height: 12 });
  doc.fillColor(colors.muted).font("Helvetica").fontSize(8).text(`${data.period.from} to ${data.period.to}  |  Africa/Lagos`, x + width * 0.62, y + 17, { width: width * 0.38, height: 12, align: "right" });
  doc.strokeColor(colors.line).lineWidth(0.7).moveTo(x, y + 35).lineTo(x + width, y + 35).stroke();
  doc.y = y + 45;
}

function drawJournalTableHeader(doc: PDFKit.PDFDocument, x: number, y: number, columns: Array<{ label: string; width: number; align: "left" | "right" }>): void {
  let cellX = x;
  for (const column of columns) {
    doc.rect(cellX, y, column.width, 26).fillAndStroke(colors.navy, colors.navy);
    doc.fillColor(colors.white).font("Helvetica-Bold").fontSize(7.5).text(column.label, cellX + 5, y + 8, { width: column.width - 10, height: 10, align: column.align, ellipsis: true });
    cellX += column.width;
  }
}

function drawCell(doc: PDFKit.PDFDocument, x: number, y: number, width: number, height: number, value: string, header: boolean, align: "left" | "right" = "left", alternate = false): void {
  doc.rect(x, y, width, height).fillAndStroke(header ? colors.navy : alternate ? colors.pale : colors.white, header ? colors.navy : colors.line);
  doc.fillColor(header ? colors.white : colors.ink).font(header ? "Helvetica-Bold" : "Helvetica").fontSize(header ? 7.5 : 8).text(value, x + 6, y + (header ? 7 : 6), {
    width: width - 12,
    height: height - 10,
    align,
    ellipsis: true,
  });
}

function addStatementNote(doc: PDFKit.PDFDocument, text: string): void {
  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  doc.fontSize(8);
  const boxHeight = doc.heightOfString(text, { width: width - 22, lineGap: 2 }) + 18;
  if (doc.y + boxHeight > doc.page.height - doc.page.margins.bottom - 10) doc.addPage();
  const y = doc.y + 4;
  doc.roundedRect(x, y, width, boxHeight, 3).fillAndStroke(colors.pale, colors.line);
  doc.fillColor(colors.muted).font("Helvetica").fontSize(8).text(text, x + 11, y + 9, { width: width - 22, lineGap: 2 });
}

function contentWidth(doc: PDFKit.PDFDocument): number {
  return doc.page.width - doc.page.margins.left - doc.page.margins.right;
}

function money(value: string, currencyCode: string): string {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return `${currencyCode} ${value}`;
  const sign = match[1] ?? "";
  const integer = match[2] ?? "0";
  const fraction = (match[3] ?? "").padEnd(2, "0");
  const groupedInteger = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${currencyCode} ${sign}${groupedInteger}.${fraction}`;
}

function displayType(type: string): string {
  if (type === "INCOME") return "Income";
  if (type === "REVERSAL") return "Reversal";
  if (type === "ADJUSTMENT") return "Adjustment";
  return "Expense";
}
