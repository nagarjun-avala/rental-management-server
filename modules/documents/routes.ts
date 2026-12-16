/**
 * Phase 5 documents for owners and tenants.
 *   GET /leases/:id/agreement        short-lived link to the agreement PDF (generated on acceptance; made on demand
 *                                    for leases accepted before Phase 5)
 *   GET /receipts?leaseId&fy         paid rent months for a financial year (HRA)
 *   GET /receipts/:invoiceId.pdf     one month's receipt
 *   GET /receipts/annual.pdf?leaseId&fy   annual rent statement
 *   GET /reports/income?fy&propertyId&format=json|csv|pdf   owner income statement
 */
import { Router, type Response } from "express";
import { fyOf, ownerReportQuerySchema, receiptsQuerySchema } from "../../contracts";
import { istToday } from "../../lib/dates";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { annualStatementPdf, generateAgreement, loadReceiptInvoice, ownerIncomeCsv, ownerIncomePdf, ownerIncomeReport, receiptPdf, receiptsFor } from "./service";

export const agreementRouter = Router();
export const receiptsRouter = Router();
export const ownerReportsRouter = Router();

function sendFile(res: Response, buf: Buffer, type: string, name: string) {
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", `attachment; filename="${name.replace(/[^\w.-]+/g, "-")}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(buf);
}

const isLegacyAgreementKey = (key: string) => /^agreements\/[^/]+\.pdf$/.test(key);

agreementRouter.get("/:id/agreement", requireAuth, async (req, res) => {
  const me = authUser(req);
  const l = await prisma.lease.findUnique({ where: { id: param(req, "id") }, select: { id: true, ownerId: true, tenantId: true, status: true, agreementKey: true } });
  if (!l || (l.ownerId !== me.sub && l.tenantId !== me.sub) || (l.tenantId === me.sub && l.status === "DRAFT")) throw notFound("Lease");
  if (!["ACTIVE", "NOTICE", "ENDED"].includes(l.status)) throw conflict("The agreement is created when the tenant accepts the lease");
  let key = l.agreementKey;
  // Agreements made before random keys (agreements/<leaseId>.pdf) are rebuilt under a new key; the old file is removed.
  if (!key || isLegacyAgreementKey(key) || (await storage.head(key)) === null) key = await generateAgreement(l.id);
  if (!key) throw conflict("The agreement couldn't be created just now. Try again in a minute.");
  res.json({ url: await storage.privateUrl(key, 300), fileName: `HomeLedger-agreement-${l.id.slice(-6)}.pdf` });
});

receiptsRouter.use(requireAuth);

receiptsRouter.get("/", async (req, res) => {
  const q = parse(receiptsQuerySchema, req.query);
  res.json(await receiptsFor(authUser(req).sub, q));
});

receiptsRouter.get("/annual.pdf", async (req, res) => {
  const me = authUser(req);
  const q = parse(receiptsQuerySchema, req.query);
  if (!q.leaseId) throw badRequest("Pick a lease");
  const l = await prisma.lease.findUnique({ where: { id: q.leaseId }, select: { ownerId: true, tenantId: true } });
  if (!l || (l.ownerId !== me.sub && l.tenantId !== me.sub)) throw notFound("Lease");
  const fy = q.fy ?? fyOf(istToday());
  sendFile(res, await annualStatementPdf(me.sub, q.leaseId, fy), "application/pdf", `rent-statement-FY${fy}-${String((fy + 1) % 100).padStart(2, "0")}.pdf`);
});

receiptsRouter.get("/:file", async (req, res) => {
  const me = authUser(req);
  const m = /^([a-z0-9]+)\.pdf$/i.exec(param(req, "file"));
  if (!m) throw notFound("Receipt");
  const inv = await loadReceiptInvoice(m[1]!);
  if (!inv || (inv.lease.ownerId !== me.sub && inv.lease.tenantId !== me.sub) || inv.kind !== "RENT") throw notFound("Receipt");
  if (inv.status !== "PAID") throw conflict("A receipt is available once the month is fully paid");
  sendFile(res, await receiptPdf(inv), "application/pdf", `rent-receipt-${inv.periodStart.toISOString().slice(0, 7)}.pdf`);
});

ownerReportsRouter.get("/income", requireAuth, requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const q = parse(ownerReportQuerySchema, req.query);
  if (q.propertyId) {
    const p = await prisma.property.findFirst({ where: { id: q.propertyId, ownerId: me.sub }, select: { id: true } });
    if (!p) throw notFound("Property");
  }
  const fy = q.fy ?? fyOf(istToday());
  const report = await ownerIncomeReport(me.sub, fy, q.propertyId);
  if (q.format === "csv") return sendFile(res, Buffer.from(ownerIncomeCsv(report)), "text/csv; charset=utf-8", `income-FY${fy}.csv`);
  if (q.format === "pdf") {
    const u = await prisma.user.findUniqueOrThrow({ where: { id: me.sub }, select: { name: true, kycProfile: { select: { legalName: true } } } });
    return sendFile(res, await ownerIncomePdf(report, u.kycProfile?.legalName ?? u.name), "application/pdf", `income-statement-FY${fy}.pdf`);
  }
  res.json(report);
});
