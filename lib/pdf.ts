/**
 * Small PDF helpers on pdfkit (built-in Helvetica, so amounts print as "Rs. 25,000": the standard PDF fonts have
 * no rupee sign). Every builder returns a Buffer.
 */
import PDFDocument from "pdfkit";

export const rs = (paise: number) => `Rs. ${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: paise % 100 ? 2 : 0 }).format(paise / 100)}`;
export const day = (d: Date | string) =>
  new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

export type Doc = InstanceType<typeof PDFDocument>;

export function render(title: string, draw: (doc: Doc) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 56, info: { Title: title, Author: "HomeLedger", Producer: "HomeLedger" } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      draw(doc);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export function header(doc: Doc, title: string, sub?: string) {
  doc.font("Helvetica-Bold").fontSize(9).fillColor("#4f46e5").text("HOMELEDGER", { characterSpacing: 1.5 });
  doc.moveDown(0.6).font("Helvetica-Bold").fontSize(18).fillColor("#0f172a").text(title);
  if (sub) doc.moveDown(0.2).font("Helvetica").fontSize(10).fillColor("#475569").text(sub);
  doc.moveDown(0.8).strokeColor("#e2e8f0").lineWidth(1).moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).stroke();
  doc.moveDown(0.8).fillColor("#0f172a");
}

export function section(doc: Doc, title: string) {
  doc.moveDown(0.6).font("Helvetica-Bold").fontSize(11).fillColor("#0f172a").text(title);
  doc.moveDown(0.3).font("Helvetica").fontSize(10).fillColor("#1e293b");
}

/** Two-column label/value rows. */
export function rows(doc: Doc, items: [string, string][]) {
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  for (const [k, v] of items) {
    const y = doc.y;
    doc.font("Helvetica").fontSize(10).fillColor("#64748b").text(k, left, y, { width: width * 0.38 });
    const h1 = doc.y - y;
    doc.font("Helvetica").fontSize(10).fillColor("#0f172a").text(v, left + width * 0.4, y, { width: width * 0.6 });
    const h2 = doc.y - y;
    doc.y = y + Math.max(h1, h2) + 4;
    doc.x = left;
  }
}

/** A simple table; numeric columns right-aligned. */
export function table(doc: Doc, cols: { label: string; width: number; align?: "left" | "right" }[], body: string[][]) {
  const left = doc.page.margins.left;
  const total = doc.page.width - left - doc.page.margins.right;
  const widths = cols.map((c) => c.width * total);
  const line = (cells: string[], bold: boolean) => {
    if (doc.y > doc.page.height - doc.page.margins.bottom - 30) doc.addPage();
    const y = doc.y;
    let x = left;
    let h = 0;
    cells.forEach((cell, i) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9).fillColor(bold ? "#334155" : "#0f172a").text(cell, x + 2, y, { width: widths[i]! - 4, align: cols[i]!.align ?? "left" });
      h = Math.max(h, doc.y - y);
      x += widths[i]!;
    });
    doc.y = y + h + 5;
    doc.strokeColor("#e2e8f0").lineWidth(0.5).moveTo(left, doc.y - 2).lineTo(left + total, doc.y - 2).stroke();
  };
  line(cols.map((c) => c.label), true);
  for (const r of body) line(r, false);
  doc.x = left;
}

export function footer(doc: Doc, text: string) {
  doc.moveDown(1.2).font("Helvetica").fontSize(8).fillColor("#94a3b8").text(text, { align: "left" });
}
