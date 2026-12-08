/**
 * HomeTrust for owners and tenants:
 *   GET  /scores/me                 my score, band, confidence, category breakdown
 *   GET  /scores/me/history         12 monthly points
 *   GET  /scores/me/events          events with reasons and their effect on today's score
 *   GET  /scores/appeals            my appeals
 *   POST /scores/appeals            contest one event
 * Who else sees a tenant's score (D4.2, Advaith 2026-12-08): only the owner of a listing the tenant shared it
 * with for that enquiry (revocable), and the owner of the tenant's current lease. Never public.
 */
import { Router } from "express";
import type { Role } from "../../generated/prisma/client";
import { scoreAppealInputSchema, scoreEventsQuerySchema, type ApplicantScoreDTO } from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth } from "../../middleware/auth";
import { appealDTO, appealInclude, currentScore, eventDTOs, refreshUser, scoreHistory } from "./service";

export const scoresRouter = Router();
scoresRouter.use(requireAuth);

/** First visit computes the score (and back-fills this user's events). */
async function ensureScored(userId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, trustScoreAt: true } });
  if (!u) throw notFound("User");
  if (!u.trustScoreAt) await refreshUser(userId);
  return u.role;
}

scoresRouter.get("/me", async (req, res) => {
  const me = authUser(req);
  const role = await ensureScored(me.sub);
  res.json(await currentScore(me.sub, role));
});

scoresRouter.get("/me/history", async (req, res) => {
  const me = authUser(req);
  await ensureScored(me.sub);
  res.json(await scoreHistory(me.sub));
});

scoresRouter.get("/me/events", async (req, res) => {
  const me = authUser(req);
  const role = await ensureScored(me.sub);
  const q = parse(scoreEventsQuerySchema, req.query);
  const rows = await prisma.scoreEvent.findMany({
    // Voided events show when an appeal or a restored listing undid them; superseded bookkeeping ones are hidden.
    where: { userId: me.sub, ...(q.category ? { category: q.category } : {}), OR: [{ voidReason: null }, { voidReason: { not: "The invoice was paid later" } }] },
    orderBy: { occurredAt: "desc" },
    take: q.limit,
    include: { appeals: { select: { id: true, seq: true, status: true, createdAt: true } } },
  });
  res.json({ items: await eventDTOs(me.sub, role, rows) });
});

scoresRouter.get("/appeals", async (req, res) => {
  const me = authUser(req);
  const rows = await prisma.scoreAppeal.findMany({ where: { userId: me.sub }, include: appealInclude, orderBy: { createdAt: "desc" } });
  res.json({ items: rows.map((a) => appealDTO(a)) });
});

scoresRouter.post("/appeals", async (req, res) => {
  const me = authUser(req);
  const input = parse(scoreAppealInputSchema, req.body);
  const ev = await prisma.scoreEvent.findUnique({ where: { id: input.eventId } });
  if (!ev || ev.userId !== me.sub) throw notFound("Score event");
  if (ev.voidedAt) throw conflict("This event no longer counts towards your score");
  if (ev.category === "SERIOUS") throw conflict("Serious events are reviewed by HomeLedger directly. Contact support to contest one.");
  const open = await prisma.scoreAppeal.findFirst({ where: { eventId: ev.id, status: "OPEN" } });
  if (open) throw conflict("You already contested this event. We'll let you know the decision.");
  const decided = await prisma.scoreAppeal.count({ where: { eventId: ev.id } });
  if (decided >= 2) throw conflict("This event has already been reviewed twice");
  const a = await prisma.scoreAppeal.create({ data: { userId: me.sub, eventId: ev.id, statement: input.statement, attachments: [] }, include: appealInclude });
  res.status(201).json(appealDTO(a));
});

/** What an owner sees about a tenant: score, breakdown and a short rental history. */
export async function applicantScore(tenantId: string, via: ApplicantScoreDTO["via"]): Promise<ApplicantScoreDTO> {
  const t = await prisma.user.findUnique({ where: { id: tenantId }, select: { id: true, name: true, role: true, trustScoreAt: true } });
  if (!t || t.role !== "TENANT") throw notFound("Tenant");
  if (!t.trustScoreAt) await refreshUser(t.id);
  const [score, leases, pay] = await Promise.all([
    currentScore(t.id, t.role as Role),
    prisma.lease.findMany({ where: { tenantId: t.id, status: { in: ["ACTIVE", "NOTICE", "ENDED"] } }, select: { startDate: true, moveOutDate: true, endedAt: true, status: true } }),
    prisma.scoreEvent.findMany({ where: { userId: t.id, category: "PAYMENT_RELIABILITY", voidedAt: null }, select: { outcome: true } }),
  ]);
  const now = Date.now();
  const months = leases.reduce((a, l) => a + Math.max(0, ((l.status === "ENDED" ? (l.moveOutDate ?? l.endedAt)?.getTime() : undefined) ?? now) - l.startDate.getTime()), 0) / (30.4375 * 86_400_000);
  return {
    tenant: { id: t.id, name: t.name },
    score,
    history: { leases: leases.length, monthsRented: Math.floor(months), invoicesPaid: pay.length, onTimePct: pay.length ? Math.round((pay.filter((p) => p.outcome >= 0.9).length / pay.length) * 100) : null },
    via,
  };
}
