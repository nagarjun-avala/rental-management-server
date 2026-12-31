/**
 * Data subject rights for owners and tenants (Settings → Privacy):
 *   - download my data (exportMyData): everything HomeLedger holds about the account, as JSON
 *   - withdraw consent and close the account (closeAccount): erases personal data, keeps what the other party or the
 *     law needs under "Deleted user"
 *
 * Integrity rules the erasure respects: the rent ledger, score events, dispute and ticket events and the admin audit
 * log are append-only (prisma/safeguards.sql), and leases, invoices and payments stay because the other party relies
 * on them. So the user row is kept and anonymized rather than deleted, and only rows that are the user's alone are
 * deleted. What is erased and kept is listed for users in contracts/legal.ts (ACCOUNT_CLOSURE_ERASES / _KEEPS).
 */
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { AccountClosureCheckDTO, AppName, ClosureBlockerDTO } from "../../contracts";
import { badRequest, HttpError, notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { writeAudit } from "../admin/audit";
import { invalidateListings } from "../listings/cache";
import { invalidateScores } from "../scores/service";

const OPEN_LEASE = ["PENDING_TENANT", "ACTIVE", "NOTICE"] as const;
const UNPAID = ["ISSUED", "PARTLY_PAID"] as const;
const OPEN_DISPUTE = ["OPEN", "UNDER_REVIEW"] as const;
const OPEN_DEPOSIT = ["PROPOSED", "DISPUTED", "AGREED"] as const;
const LIVE_LISTING = ["DRAFT", "ACTIVE", "PAUSED"] as const;

/** Fields never put in an export: secrets and internal storage keys. */
const SECRET_KEYS = new Set(["passwordHash", "tokenHash", "key", "proofKey", "agreementKey", "billKey", "twoFactorSecret"]);

function jsonSafe(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (k, v) => {
      if (SECRET_KEYS.has(k)) return undefined;
      if (typeof v === "bigint") return v.toString();
      return v;
    }),
  );
}

/** Everything HomeLedger holds about this account. Other people's personal data is left out (e.g. enquiries sent to an owner). */
export async function exportMyData(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.closedAt) throw notFound("User");
  const party = { OR: [{ ownerId: userId }, { tenantId: userId }] };
  const [
    consents, kycProfile, kycDocuments, references, properties, enquiries, savedSearches, savedHomes, leases, payments,
    tickets, repairBills, disputes, reviewsGiven, reviewsReceived, scoreSnapshots, scoreEvents, scoreAppeals,
    scoreShares, notifications, notificationPreferences, emails, invites, messagesSent, ownerExpenses,
  ] = await Promise.all([
    prisma.consentRecord.findMany({ where: { userId }, orderBy: { givenAt: "asc" } }),
    prisma.kycProfile.findUnique({ where: { userId } }),
    prisma.kycDocument.findMany({ where: { userId }, orderBy: { createdAt: "asc" } }),
    prisma.reference.findMany({ where: { tenantId: userId } }),
    prisma.property.findMany({ where: { ownerId: userId }, include: { listings: true, photos: true } }),
    prisma.enquiry.findMany({ where: { fromUserId: userId }, include: { listing: { select: { id: true, title: true } } } }),
    prisma.savedSearch.findMany({ where: { userId } }),
    prisma.savedListing.findMany({ where: { userId }, include: { listing: { select: { id: true, title: true } } } }),
    prisma.lease.findMany({ where: party, include: { property: { select: { title: true, city: true } }, invoices: true } }),
    prisma.payment.findMany({ where: { lease: party } }),
    prisma.ticket.findMany({ where: { lease: party }, include: { events: true } }),
    prisma.repairExpense.findMany({ where: { lease: party } }),
    prisma.dispute.findMany({ where: { OR: [{ raisedById: userId }, { againstId: userId }] }, include: { events: true } }),
    prisma.review.findMany({ where: { raterId: userId } }),
    prisma.review.findMany({ where: { rateeId: userId, visibleAt: { not: null } }, select: { id: true, leaseId: true, kind: true, rating: true, answers: true, visibleAt: true, hiddenAt: true } }),
    prisma.scoreSnapshot.findMany({ where: { userId }, orderBy: { computedAt: "asc" } }),
    prisma.scoreEvent.findMany({ where: { userId }, orderBy: { occurredAt: "asc" } }),
    prisma.scoreAppeal.findMany({ where: { userId } }),
    prisma.scoreShare.findMany({ where: { tenantId: userId } }),
    prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "asc" } }),
    prisma.notificationPreference.findMany({ where: { userId } }),
    prisma.emailDelivery.findMany({ where: { userId }, select: { type: true, status: true, toEmail: true, sentAt: true, createdAt: true } }),
    prisma.tenantInvite.findMany({ where: { ownerId: userId }, orderBy: { createdAt: "asc" } }),
    prisma.message.findMany({ where: { senderId: userId }, select: { id: true, conversationId: true, body: true, createdAt: true }, orderBy: { createdAt: "asc" } }),
    prisma.ownerExpense.findMany({ where: { ownerId: userId }, orderBy: { spentOn: "asc" } }),
  ]);
  return jsonSafe({
    exportedAt: new Date().toISOString(),
    format: "HomeLedger data export v1",
    note: "Your personal data on HomeLedger. Files (photos, proofs, documents) are listed but not included; download them from the app.",
    account: user,
    consents,
    verification: { profile: kycProfile, documents: kycDocuments, references },
    properties,
    ownerExpenses,
    enquiriesSent: enquiries,
    tenantInvites: invites,
    savedSearches,
    savedHomes,
    leases,
    payments,
    maintenance: { tickets, repairBills },
    disputes,
    reviews: { given: reviewsGiven, received: reviewsReceived },
    homeTrust: { current: { score: user.trustScore, confidence: user.trustConfidence, at: user.trustScoreAt }, snapshots: scoreSnapshots, events: scoreEvents, appeals: scoreAppeals, shares: scoreShares },
    messagesSent,
    notifications: { inApp: notifications, emailPreferences: notificationPreferences, emailsSent: emails },
  });
}

/** Open items that must be settled before the account can be closed (the other party depends on them). */
export async function closureBlockers(userId: string, role: "OWNER" | "TENANT" = "TENANT"): Promise<ClosureBlockerDTO[]> {
  const rentPage = role === "OWNER" ? "/rent" : "/payments";
  const party = { OR: [{ ownerId: userId }, { tenantId: userId }] };
  const [leases, invoices, payments, disputes, deposits, bills] = await Promise.all([
    prisma.lease.findMany({ where: { ...party, status: { in: [...OPEN_LEASE] } }, select: { id: true, status: true, property: { select: { title: true } } } }),
    prisma.rentInvoice.findMany({ where: { status: { in: [...UNPAID] }, lease: party }, select: { id: true, seq: true, leaseId: true } }),
    prisma.payment.findMany({ where: { status: "PENDING_CONFIRMATION", lease: party }, select: { id: true, leaseId: true } }),
    prisma.dispute.findMany({ where: { status: { in: [...OPEN_DISPUTE] }, OR: [{ raisedById: userId }, { againstId: userId }] }, select: { id: true, seq: true, subjectLabel: true } }),
    prisma.depositSettlement.findMany({ where: { status: { in: [...OPEN_DEPOSIT] }, lease: party }, select: { leaseId: true, status: true, lease: { select: { property: { select: { title: true } } } } } }),
    prisma.repairExpense.findMany({ where: { status: "PENDING", lease: party }, select: { id: true, seq: true, description: true } }),
  ]);
  const out: ClosureBlockerDTO[] = [];
  for (const l of leases) out.push({ kind: "LEASE", label: `Lease for ${l.property.title} is ${l.status === "PENDING_TENANT" ? "waiting to be accepted" : "still running"}`, link: `/leases/${l.id}` });
  if (invoices.length) out.push({ kind: "INVOICE", label: `${invoices.length} rent invoice${invoices.length > 1 ? "s are" : " is"} not fully paid`, link: rentPage });
  if (payments.length) out.push({ kind: "PAYMENT", label: `${payments.length} payment${payments.length > 1 ? "s are" : " is"} waiting for ${role === "OWNER" ? "you" : "the owner"} to confirm`, link: rentPage });
  for (const d of disputes) out.push({ kind: "DISPUTE", label: `Dispute DSP-${String(d.seq).padStart(6, "0")} (${d.subjectLabel}) is open`, link: `/disputes/${d.id}` });
  for (const s of deposits) out.push({ kind: "DEPOSIT", label: `Deposit for ${s.lease.property.title} is ${s.status === "AGREED" ? "agreed but not refunded yet" : "not settled yet"}`, link: `/leases/${s.leaseId}` });
  for (const b of bills) out.push({ kind: "REPAIR_BILL", label: `Repair bill EXP-${String(b.seq).padStart(6, "0")} (${b.description}) is waiting for a decision`, link: "/maintenance" });
  return out;
}

export async function closureCheck(userId: string, role: "OWNER" | "TENANT"): Promise<AccountClosureCheckDTO> {
  const blockers = await closureBlockers(userId, role);
  return { canClose: blockers.length === 0, blockers };
}

/**
 * Withdraws every consent, closes the account and erases personal data. Needs the password. Refuses (409) while
 * anything listed by closureBlockers is open. Files are removed after the database changes commit.
 */
export async function closeAccount(userId: string, password: string, meta: { app: AppName; ip?: string | null }) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.closedAt || !user.isActive) throw notFound("User");
  if (!(await bcrypt.compare(password, user.passwordHash)))
    throw badRequest("Your password is incorrect", { formErrors: [], fieldErrors: { password: ["Your password is incorrect"] } });
  const blockers = await closureBlockers(userId, user.role);
  if (blockers.length) throw new HttpError(409, "CONFLICT", "Settle these first, then close your account", { blockers });

  const kycKeys = (await prisma.kycDocument.findMany({ where: { userId }, select: { key: true } })).map((d) => d.key);
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: {
        name: "Deleted user",
        // Unique per role, never deliverable (.invalid), and frees the real address for a new sign-up.
        email: `deleted-${userId}@deleted.invalid`,
        phone: null,
        rentUpiId: null,
        passwordHash: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 4),
        isActive: false,
        disabledAt: now,
        disabledReason: "USER_REQUEST",
        closedAt: now,
      },
    });
    // Consent log: withdrawn, and the IP and browser that proved it are blanked (the trigger allows exactly this).
    await tx.consentRecord.updateMany({ where: { userId, withdrawnAt: null }, data: { withdrawnAt: now } });
    await tx.consentRecord.updateMany({ where: { userId }, data: { ip: null, userAgent: null } });
    // Sessions and pending links.
    await tx.refreshToken.deleteMany({ where: { userId } });
    await tx.passwordResetToken.deleteMany({ where: { userId } });
    await tx.emailChangeRequest.deleteMany({ where: { userId } });
    // The user's own data with nothing depending on it.
    await tx.savedSearch.deleteMany({ where: { userId } });
    await tx.savedListing.deleteMany({ where: { userId } });
    await tx.ownerExpense.deleteMany({ where: { ownerId: userId } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.notificationPreference.deleteMany({ where: { userId } });
    // This phone, and any other, stops getting pushes for the closed account.
    await tx.pushDevice.deleteMany({ where: { userId } });
    await tx.emailDelivery.updateMany({ where: { userId, status: { in: ["QUEUED", "SENDING"] } }, data: { status: "SKIPPED", error: "Account closed" } });
    await tx.emailDelivery.updateMany({ where: { userId }, data: { toEmail: null } });
    await tx.reference.deleteMany({ where: { tenantId: userId } });
    await tx.payoutAccount.updateMany({ where: { userId }, data: { beneficiaryName: "Deleted user", bankAccountLast4: "0000", ifsc: "DELETED", status: "SUSPENDED", suspendedReason: "Account closed" } });
    // Verification: files go, numbers and income go. Badge dates stay (score history refers to them).
    await tx.kycDocument.updateMany({ where: { userId }, data: { last4: null, extracted: {} } });
    await tx.kycProfile.updateMany({ where: { userId }, data: { pan: null, monthlyIncomePaise: null, legalName: null } });
    // Enquiries the tenant sent: message and contact details go; scores stop being shared.
    await tx.enquiry.updateMany({ where: { fromUserId: userId }, data: { message: "[removed: account closed]", phone: null, offerNote: null } });
    await tx.enquiry.updateMany({ where: { fromUserId: userId, status: { in: ["NEW", "RESPONDED", "SHORTLISTED"] } }, data: { status: "CLOSED" } });
    await tx.scoreShare.updateMany({ where: { tenantId: userId, revokedAt: null }, data: { revokedAt: now } });
    // Messages the user sent to owners or tenants: the text goes (the other side sees that a message was removed).
    await tx.message.updateMany({ where: { senderId: userId }, data: { body: "[removed: account closed]" } });
    // Owners: waiting invites are called off and the invitees' contact details erased.
    await tx.tenantInvite.updateMany({ where: { ownerId: userId, status: "PENDING" }, data: { status: "CANCELLED" } });
    await tx.tenantInvite.updateMany({ where: { ownerId: userId }, data: { email: null, phone: null, name: null } });
    // Owners: live listings come down.
    await tx.listing.updateMany({ where: { property: { ownerId: userId }, status: { in: [...LIVE_LISTING] } }, data: { status: "ARCHIVED", takenDownAt: now } });
    await writeAudit(tx, null, meta.ip, {
      action: "user.account.close",
      targetType: "user",
      targetId: userId,
      targetLabel: `Deleted user · ${user.role.toLowerCase()}`,
      note: `Closed from the ${meta.app} app; consents withdrawn, personal data erased`,
    });
  });

  for (const key of kycKeys) {
    await storage.remove(key).catch((err) => logger.warn({ err, userId }, "Couldn't remove a verification file of a closed account"));
  }
  await invalidateScores(userId);
  if (user.role === "OWNER") await invalidateListings();
}
