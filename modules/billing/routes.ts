/**
 * Tenant and owner billing API.
 *   /invoices          list, summary (owner), detail, checkout (tenant), offline payment, void (owner)
 *   /payments          verify checkout (tenant), mock-complete (mock gateway), confirm / reject (owner)
 *   /payout-account    owner's Razorpay Route linked account
 *   /leases/:id/statement  is in leases/routes.ts
 */
import crypto from "node:crypto";
import { Router, type Request } from "express";
import { Prisma } from "../../generated/prisma/client";
import {
  invoiceListQuerySchema,
  invoiceNo,
  mockCompleteSchema,
  offlinePaymentSchema,
  payoutAccountInputSchema,
  PROOF_REQUIRED_METHODS,
  proofUploadRequestSchema,
  rejectPaymentSchema,
  rentUpiInputSchema,
  UTR_RE,
  verifyCheckoutSchema,
  voidInvoiceSchema,
  type CheckoutDTO,
  type InvoiceFilter,
  type OwnerRentSummaryDTO,
  type RentUpiDTO,
} from "../../contracts";
import { config } from "../../config";
import { addMonths, istToday, monthStart, ym } from "../../lib/dates";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { uploadLimiter } from "../../lib/rate-limit";
import { storage } from "../../lib/storage";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { convenienceFee, gateway, mockCheckout } from "./gateway";
import { confirmOffline, markFailed, voidInvoice } from "./service";
import { invoiceDto, invoiceInclude, payoutAccountDto, paymentDto } from "./serialize";
import { finishCheckout } from "./webhooks";
import { notifyPaymentConfirmed, notifyPaymentRejected, notifyPaymentReported } from "./notifications";

function proofKeyFor(leaseId: string, contentType: string) {
  const ext = contentType === "application/pdf" ? "pdf" : contentType.split("/")[1]!.replace("jpeg", "jpg");
  return `proofs/${leaseId}/${crypto.randomUUID()}.${ext}`;
}

export const invoicesRouter = Router();
export const paymentsRouter = Router();
export const payoutAccountRouter = Router();
invoicesRouter.use(requireAuth);
paymentsRouter.use(requireAuth);
payoutAccountRouter.use(requireAuth, requireRole("OWNER"));

function partyWhere(req: Request): Prisma.RentInvoiceWhereInput {
  const me = authUser(req);
  return me.role === "OWNER" ? { lease: { ownerId: me.sub } } : { lease: { tenantId: me.sub } };
}

function filterWhere(f: InvoiceFilter, today: Date): Prisma.RentInvoiceWhereInput {
  switch (f) {
    case "OPEN":
      return { status: { in: ["ISSUED", "PARTLY_PAID"] } };
    case "OVERDUE":
      return { status: { in: ["ISSUED", "PARTLY_PAID"] }, dueDate: { lt: today } };
    case "PAID":
      return { status: "PAID" };
    case "VOID":
      return { status: "VOID" };
    default:
      return {};
  }
}

async function loadInvoice(req: Request) {
  const me = authUser(req);
  const inv = await prisma.rentInvoice.findUnique({ where: { id: param(req, "id") }, include: invoiceInclude });
  if (!inv) throw notFound("Invoice");
  const isOwner = inv.lease.ownerId === me.sub;
  const isTenant = inv.lease.tenantId === me.sub;
  if (!isOwner && !isTenant) throw notFound("Invoice");
  return { inv, isOwner, isTenant, me };
}

// ---------- Invoices ----------
invoicesRouter.get("/", async (req, res) => {
  const q = parse(invoiceListQuerySchema, req.query);
  const today = istToday();
  const base: Prisma.RentInvoiceWhereInput = { ...partyWhere(req), ...(q.leaseId ? { leaseId: q.leaseId } : {}) };
  const where = { ...base, ...filterWhere(q.filter, today) };
  const [rows, total, ...counts] = await Promise.all([
    prisma.rentInvoice.findMany({ where, include: invoiceInclude, orderBy: [{ dueDate: "desc" }, { seq: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.rentInvoice.count({ where }),
    ...(["ALL", "OPEN", "OVERDUE", "PAID", "VOID"] as const).map((f) => prisma.rentInvoice.count({ where: { ...base, ...filterWhere(f, today) } })),
  ]);
  res.json({
    items: rows.map((r) => invoiceDto(r, today)),
    total,
    page: q.page,
    pageSize: q.pageSize,
    counts: { ALL: counts[0], OPEN: counts[1], OVERDUE: counts[2], PAID: counts[3], VOID: counts[4] },
  });
});

/** Owner: this month's billing and collection, and the last 6 months' collection rate. */
invoicesRouter.get("/summary", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const today = istToday();
  const thisMonth = monthStart(today);
  const from = addMonths(thisMonth, -5);
  const invoices = await prisma.rentInvoice.findMany({
    where: { lease: { ownerId: me.sub }, kind: "RENT", status: { not: "VOID" }, periodStart: { gte: from } },
    select: { periodStart: true, dueDate: true, totalPaise: true, paidPaise: true, status: true },
  });
  const open = await prisma.rentInvoice.findMany({
    where: { lease: { ownerId: me.sub }, status: { in: ["ISSUED", "PARTLY_PAID"] } },
    select: { dueDate: true, totalPaise: true, paidPaise: true },
  });
  const pendingConfirmationCount = await prisma.payment.count({ where: { lease: { ownerId: me.sub }, status: "PENDING_CONFIRMATION" } });
  const received = await prisma.payment.aggregate({
    where: { lease: { ownerId: me.sub }, status: { in: ["CAPTURED", "CONFIRMED"] }, paidAt: { gte: thisMonth } },
    _sum: { amountPaise: true },
  });
  const months = Array.from({ length: 6 }, (_, i) => ym(addMonths(from, i)));
  const collection = months.map((m) => {
    const rows = invoices.filter((i) => ym(i.periodStart) === m);
    const billed = rows.reduce((s, r) => s + r.totalPaise, 0);
    const collected = rows.reduce((s, r) => s + Math.min(r.paidPaise, r.totalPaise), 0);
    return { month: m, billedPaise: billed, collectedPaise: collected, pct: billed ? Math.round((collected / billed) * 100) : null };
  });
  const cur = collection[collection.length - 1];
  const overdue = open.filter((o) => o.dueDate < today);
  const out: OwnerRentSummaryDTO = {
    month: ym(thisMonth),
    billedPaise: cur.billedPaise,
    collectedPaise: cur.collectedPaise,
    duePaise: open.filter((o) => o.dueDate >= today).reduce((s, o) => s + o.totalPaise - o.paidPaise, 0),
    overduePaise: overdue.reduce((s, o) => s + o.totalPaise - o.paidPaise, 0),
    overdueCount: overdue.length,
    pendingConfirmationCount,
    receivedThisMonthPaise: received._sum.amountPaise ?? 0,
    collection,
  };
  res.json(out);
});

invoicesRouter.get("/:id", async (req, res) => {
  const { inv } = await loadInvoice(req);
  res.json(invoiceDto(inv));
});

/** Tenant: start an online payment for what's outstanding. Reuses a live checkout for the same amount. */
invoicesRouter.post("/:id/checkout", requireRole("TENANT"), async (req, res) => {
  const { inv, isTenant, me } = await loadInvoice(req);
  if (!isTenant) throw forbidden();
  if (inv.status !== "ISSUED" && inv.status !== "PARTLY_PAID") throw conflict(`This invoice is ${inv.status.toLowerCase().replace("_", " ")}`);
  const outstanding = inv.totalPaise - inv.paidPaise;
  if (outstanding < 100) throw conflict("Nothing left to pay on this invoice");
  const payout = await prisma.payoutAccount.findUnique({ where: { userId: inv.lease.ownerId } });
  if (payout?.status !== "ACTIVE" || !payout.linkedAccountId) {
    throw conflict("Your owner hasn't set up online rent collection yet. Pay them directly and record the payment here.");
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { id: me.sub } });
  const g = gateway();
  if (g.name === "NONE") throw conflict("Online card payments aren't available. Pay your owner by UPI or directly, then record the payment here.");
  const number = invoiceNo(inv.seq);
  const description = inv.kind === "DEPOSIT" ? `Security deposit, ${inv.lease.property.title}` : `Rent for ${inv.periodStart.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" })}, ${inv.lease.property.title}`;

  const ttl = new Date(Date.now() - config.CHECKOUT_TTL_MINUTES * 60_000);
  const fee = convenienceFee(outstanding);
  let payment = await prisma.payment.findFirst({ where: { invoiceId: inv.id, status: "CREATED" } });
  if (payment && (payment.amountPaise !== outstanding || payment.convenienceFeePaise !== fee || payment.createdAt < ttl || payment.transferAccount !== payout.linkedAccountId)) {
    await markFailed(payment, "Replaced by a new checkout");
    payment = null;
  }
  if (!payment) {
    const { orderId } = await g.createOrder({
      amountPaise: outstanding + fee,
      transferPaise: outstanding,
      receipt: number,
      notes: { invoice: number, lease: inv.leaseId },
      transferTo: payout.linkedAccountId,
    });
    try {
      payment = await prisma.payment.create({
        data: {
          invoiceId: inv.id,
          leaseId: inv.leaseId,
          payerId: me.sub,
          channel: "ONLINE",
          status: "CREATED",
          amountPaise: outstanding,
          convenienceFeePaise: fee,
          gateway: g.name,
          gatewayOrderId: orderId,
          transferAccount: payout.linkedAccountId,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw conflict("A payment for this invoice just started. Try again in a moment.");
      throw e;
    }
  }
  const out: CheckoutDTO = {
    paymentId: payment.id,
    gateway: g.name,
    orderId: payment.gatewayOrderId!,
    amountPaise: payment.amountPaise + payment.convenienceFeePaise,
    invoiceAmountPaise: payment.amountPaise,
    convenienceFeePaise: payment.convenienceFeePaise,
    currency: "INR",
    keyId: g.keyId,
    invoiceNumber: number,
    // Razorpay Checkout shows this line, so the tenant sees why the total is above the rent.
    description: payment.convenienceFeePaise > 0 ? `${description} · incl. ₹${(payment.convenienceFeePaise / 100).toFixed(2)} convenience fee` : description,
    prefill: { name: user.name, email: user.email, contact: user.phone },
  };
  res.status(201).json(out);
});

/** Presigned upload for a payment proof (UPI receipt screenshot, bank slip). Private storage, scoped to the lease. */
invoicesRouter.post("/:id/proof-upload-url", uploadLimiter, async (req, res) => {
  const { inv, isOwner, isTenant } = await loadInvoice(req);
  if (!isOwner && !isTenant) throw forbidden();
  const input = parse(proofUploadRequestSchema, req.body);
  const key = proofKeyFor(inv.leaseId, input.contentType);
  res.status(201).json({ key, upload: await storage.createUploadUrl(key, input.contentType, input.sizeBytes) });
});

/** Tenant reports, or owner records, money paid outside the app. Owner records are confirmed at once. */
invoicesRouter.post("/:id/offline", async (req, res) => {
  const { inv, isOwner, isTenant, me } = await loadInvoice(req);
  if (!isOwner && !isTenant) throw forbidden();
  if (inv.status !== "ISSUED" && inv.status !== "PARTLY_PAID") throw conflict(`This invoice is ${inv.status.toLowerCase().replace("_", " ")}`);
  const input = parse(offlinePaymentSchema, req.body);
  if (input.paidOn > istToday()) throw badRequest("The payment date can't be in the future");
  const pending = inv.payments.filter((p) => p.status === "PENDING_CONFIRMATION").reduce((s, p) => s + p.amountPaise, 0);
  const room = inv.totalPaise - inv.paidPaise - (isTenant ? pending : 0);
  if (input.amountPaise > room) throw badRequest(`That's more than the ${room <= 0 ? "nothing" : `₹${(room / 100).toLocaleString("en-IN")}`} left to pay on this invoice`);
  if (isTenant && input.method === "UPI" && !(input.reference && UTR_RE.test(input.reference))) {
    throw badRequest("Enter the 12-digit UPI reference (UTR) from your UPI app's payment details");
  }
  if (isTenant && (PROOF_REQUIRED_METHODS as readonly string[]).includes(input.method) && !input.proofKey) {
    throw badRequest("Attach a screenshot or PDF of the payment receipt");
  }
  let proof: { proofKey: string; proofContentType: string; proofSha256: string } | null = null;
  if (input.proofKey) {
    if (!input.proofKey.startsWith(`proofs/${inv.leaseId}/`)) throw badRequest("Upload the proof for this invoice first");
    const file = await storage.read(input.proofKey);
    if (!file) throw badRequest("Proof not found. Upload it before sending.");
    const sha = crypto.createHash("sha256").update(file).digest("hex");
    const dupe = await prisma.payment.findFirst({ where: { leaseId: inv.leaseId, proofSha256: sha, status: { in: ["PENDING_CONFIRMATION", "CONFIRMED"] } }, select: { id: true } });
    if (dupe) throw conflict("This receipt is already attached to another payment");
    const ext = input.proofKey.split(".").pop();
    const proofContentType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    proof = { proofKey: input.proofKey, proofContentType, proofSha256: sha };
  }
  if (input.method === "UPI" && input.reference && UTR_RE.test(input.reference)) {
    // The same UPI transaction can't pay two invoices (or be reported twice).
    const dup = await prisma.payment.findFirst({ where: { leaseId: inv.leaseId, method: "UPI", reference: input.reference, status: { in: ["PENDING_CONFIRMATION", "CONFIRMED"] } } });
    if (dup) throw conflict("That UPI reference (UTR) is already recorded on this lease");
  }

  const payment = await prisma.$transaction(async (tx) => {
    const p = await tx.payment.create({
      data: {
        invoiceId: inv.id,
        leaseId: inv.leaseId,
        payerId: inv.lease.tenantId,
        channel: "OFFLINE",
        method: input.method,
        status: "PENDING_CONFIRMATION",
        amountPaise: input.amountPaise,
        reference: input.reference,
        ...proof,
        recordedById: me.sub,
        paidAt: input.paidOn,
      },
    });
    if (isOwner) await confirmOffline(tx, p);
    return p;
  });
  if (isOwner) await notifyPaymentConfirmed(payment.id, true);
  else await notifyPaymentReported(payment.id);
  const fresh = await prisma.rentInvoice.findUniqueOrThrow({ where: { id: inv.id }, include: invoiceInclude });
  res.status(201).json({ payment: paymentDto(await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } }), inv.lease), invoice: invoiceDto(fresh) });
});

/** Owner: cancel an unpaid invoice (for example, rent waived for a month). */
invoicesRouter.post("/:id/void", requireRole("OWNER"), async (req, res) => {
  const { inv, isOwner } = await loadInvoice(req);
  if (!isOwner) throw forbidden();
  const { reason } = parse(voidInvoiceSchema, req.body);
  if (inv.status !== "ISSUED" || inv.paidPaise > 0) throw conflict("Only unpaid invoices can be voided");
  if (inv.payments.some((p) => p.status === "PENDING_CONFIRMATION" || p.status === "CREATED")) {
    throw conflict("This invoice has a payment in progress or waiting for your confirmation. Deal with that first.");
  }
  const ok = await prisma.$transaction((tx) => voidInvoice(tx, inv, reason));
  if (!ok) throw conflict("This invoice changed. Refresh and try again.");
  res.json(invoiceDto(await prisma.rentInvoice.findUniqueOrThrow({ where: { id: inv.id }, include: invoiceInclude })));
});

// ---------- Payments ----------
async function loadPayment(req: Request) {
  const me = authUser(req);
  const p = await prisma.payment.findUnique({ where: { id: param(req, "id") }, include: { lease: { select: { ownerId: true, tenantId: true } } } });
  if (!p) throw notFound("Payment");
  const isOwner = p.lease.ownerId === me.sub;
  const isTenant = p.lease.tenantId === me.sub;
  if (!isOwner && !isTenant) throw notFound("Payment");
  return { p, isOwner, isTenant };
}

async function invoiceFor(paymentId: string) {
  const p = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  return invoiceDto(await prisma.rentInvoice.findUniqueOrThrow({ where: { id: p.invoiceId }, include: invoiceInclude }));
}

/** Tenant: Razorpay Checkout handed back a signed payment. */
paymentsRouter.post("/:id/verify", requireRole("TENANT"), async (req, res) => {
  const { p, isTenant } = await loadPayment(req);
  if (!isTenant || p.channel !== "ONLINE") throw forbidden();
  const input = parse(verifyCheckoutSchema, req.body);
  await finishCheckout(p, input);
  res.json(await invoiceFor(p.id));
});

/** Mock gateway only: stands in for Razorpay Checkout in development and tests. */
paymentsRouter.post("/:id/mock-complete", requireRole("TENANT"), async (req, res) => {
  if (gateway().name !== "MOCK") throw notFound("Route");
  const { p, isTenant } = await loadPayment(req);
  if (!isTenant || p.channel !== "ONLINE" || !p.gatewayOrderId) throw forbidden();
  if (p.status !== "CREATED") throw conflict("This checkout is no longer open");
  const { outcome, method } = parse(mockCompleteSchema, req.body);
  const signed = mockCheckout(p.gatewayOrderId, p.amountPaise + p.convenienceFeePaise, outcome, method);
  if (outcome === "failure") {
    await markFailed(p, "Payment declined by the bank (mock)", signed.razorpay_payment_id);
  } else {
    await finishCheckout(p, signed);
  }
  res.json(await invoiceFor(p.id));
});

/** Short-lived link to a payment's proof file, for the lease's owner and tenant (and the payer). */
paymentsRouter.get("/:id/proof", async (req, res) => {
  const { p, isOwner, isTenant } = await loadPayment(req);
  if (!isOwner && !isTenant) throw forbidden();
  if (!p.proofKey) throw notFound("Proof");
  res.json({ url: await storage.privateUrl(p.proofKey, 300), contentType: p.proofContentType });
});

paymentsRouter.post("/:id/confirm", requireRole("OWNER"), async (req, res) => {
  const { p, isOwner } = await loadPayment(req);
  if (!isOwner) throw forbidden();
  if (p.status !== "PENDING_CONFIRMATION") throw conflict("This payment isn't waiting for confirmation");
  const inv = await prisma.rentInvoice.findUniqueOrThrow({ where: { id: p.invoiceId } });
  if (inv.status === "VOID") throw conflict("This invoice was voided");
  if (p.amountPaise > inv.totalPaise - inv.paidPaise) throw conflict("This would pay more than is left on the invoice. Reject it and ask the tenant to record the right amount.");
  const ok = await prisma.$transaction((tx) => confirmOffline(tx, p));
  if (!ok) throw conflict("This payment changed. Refresh and try again.");
  await notifyPaymentConfirmed(p.id);
  res.json(await invoiceFor(p.id));
});

paymentsRouter.post("/:id/reject", requireRole("OWNER"), async (req, res) => {
  const { p, isOwner } = await loadPayment(req);
  if (!isOwner) throw forbidden();
  const { reason } = parse(rejectPaymentSchema, req.body);
  const r = await prisma.payment.updateMany({ where: { id: p.id, status: "PENDING_CONFIRMATION" }, data: { status: "REJECTED", rejectReason: reason } });
  if (!r.count) throw conflict("This payment isn't waiting for confirmation");
  await notifyPaymentRejected(p.id);
  res.json(await invoiceFor(p.id));
});

// ---------- Owner UPI ID for direct rent ----------
/** The UPI ID tenants pay this owner's rent to. Tenants then report the UTR and the owner confirms it. */
payoutAccountRouter.get("/upi", async (req, res) => {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: authUser(req).sub }, select: { rentUpiId: true } });
  const out: RentUpiDTO = { upiId: u.rentUpiId };
  res.json(out);
});
payoutAccountRouter.put("/upi", async (req, res) => {
  const { upiId } = parse(rentUpiInputSchema, req.body);
  const u = await prisma.user.update({ where: { id: authUser(req).sub }, data: { rentUpiId: upiId }, select: { rentUpiId: true } });
  req.log.info({ hasUpi: Boolean(u.rentUpiId) }, "Owner rent UPI ID updated");
  const out: RentUpiDTO = { upiId: u.rentUpiId };
  res.json(out);
});

// ---------- Owner payout account ----------
payoutAccountRouter.get("/", async (req, res) => {
  const a = await prisma.payoutAccount.findUnique({ where: { userId: authUser(req).sub } });
  res.json({ account: a ? payoutAccountDto(a) : null, gateway: gateway().name });
});

/**
 * Owner sends bank details for online rent. Mock gateway: activates at once with a fake linked account.
 * Razorpay: stays PENDING until finance links the Route account in the admin console.
 */
payoutAccountRouter.put("/", async (req, res) => {
  const me = authUser(req);
  const input = parse(payoutAccountInputSchema, req.body);
  const existing = await prisma.payoutAccount.findUnique({ where: { userId: me.sub } });
  if (existing?.status === "SUSPENDED") throw new HttpError(409, "CONFLICT", "Online rent is suspended for your account. Contact HomeLedger support.");
  const mock = gateway().name === "MOCK";
  const data = {
    beneficiaryName: input.beneficiaryName,
    bankAccountLast4: input.accountNumber.slice(-4),
    ifsc: input.ifsc,
    status: mock ? ("ACTIVE" as const) : ("PENDING" as const),
    linkedAccountId: mock ? `acc_mock${me.sub.slice(-10)}` : null,
    activatedAt: mock ? new Date() : null,
  };
  const a = await prisma.payoutAccount.upsert({ where: { userId: me.sub }, create: { userId: me.sub, ...data }, update: data });
  res.json({ account: payoutAccountDto(a), gateway: gateway().name });
});
