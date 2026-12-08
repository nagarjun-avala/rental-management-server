/**
 * Admin stage 4: HomeTrust.
 *   GET  /admin/scores/stats                    distribution per role, open appeals         scores.read
 *   GET  /admin/scores/movements?days=30        biggest score changes and why               scores.read
 *   GET  /admin/scores/model                    model constants (read-only)                 scores.read
 *   GET  /admin/scores/appeals?status=OPEN      appeals queue                               scores.read
 *   POST /admin/scores/appeals/:id/decide       uphold (void event, recompute) or reject    scores.manage
 *   GET  /admin/scores/users/:id                one user's score, history, events, appeals  scores.read
 *   POST /admin/scores/users/:id/serious-events record a serious event                      scores.serious (super admin)
 */
import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import {
  appealNo,
  defaultCorrection,
  HTS_MODEL,
  ROLES,
  SCORE_APPEAL_STATUSES,
  SCORE_BANDS,
  scoreAppealDecideSchema,
  seriousEventInputSchema,
  SERIOUS_EVENT_KINDS,
  type AdminScoreMovementDTO,
  type AdminScoreStatsDTO,
  type AdminUserScoresDTO,
  type Role,
  type ScoreBand,
} from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { appealDTO, appealInclude, currentScore, eventDTOs, refreshUser, scoreHistory } from "../scores/service";
import { eventImpacts } from "../scores/engine";
import { recordAudit } from "./audit";
import { currentAdmin, requirePermission } from "./guard";

export const adminScoresRouter = Router();

/** "Rent for Oct 2026 paid 1 day late" → "Rent for Oct 2026 counted as paid on time (appeal APL-000001)". */
export function correctedReason(reason: string, no: string) {
  const rent = /^(Rent for .+?) (?:paid|not paid)\b/.exec(reason);
  return rent ? `${rent[1]} counted as paid on time (appeal ${no})` : `Corrected on appeal ${no}: ${reason}`;
}
const DAY = 86_400_000;

adminScoresRouter.get("/model", (_req, res) => {
  res.json(HTS_MODEL);
});

adminScoresRouter.get("/stats", async (_req, res) => {
  const since90 = new Date(Date.now() - 90 * DAY);
  const since30 = new Date(Date.now() - 30 * DAY);
  const [rows, buckets, openAppeals, serious, events30d] = await Promise.all([
    prisma.$queryRaw<{ role: Role; users: bigint; scored: bigint; avg: number | null; low: bigint; rebuilding: bigint; fair: bigint; good: bigint; excellent: bigint }[]>`
      SELECT role::text AS role, count(*) AS users, count("trustScore") AS scored, avg("trustScore")::float AS avg,
        count(*) FILTER (WHERE "trustScore" IS NOT NULL AND "trustConfidence" < ${HTS_MODEL.lowConfidence}) AS low,
        count(*) FILTER (WHERE "trustScore" BETWEEN 300 AND 499) AS rebuilding,
        count(*) FILTER (WHERE "trustScore" BETWEEN 500 AND 649) AS fair,
        count(*) FILTER (WHERE "trustScore" BETWEEN 650 AND 749) AS good,
        count(*) FILTER (WHERE "trustScore" >= 750) AS excellent
      FROM users WHERE "isActive" GROUP BY role`,
    prisma.$queryRaw<{ role: Role; b: number; n: bigint }[]>`
      SELECT role::text AS role, LEAST(11, floor(("trustScore" - 300) / 50))::int AS b, count(*) AS n
      FROM users WHERE "trustScore" IS NOT NULL AND "isActive" GROUP BY 1, 2`,
    prisma.scoreAppeal.count({ where: { status: "OPEN" } }),
    prisma.scoreEvent.count({ where: { category: "SERIOUS", createdAt: { gte: since90 }, voidedAt: null } }),
    prisma.scoreEvent.count({ where: { createdAt: { gte: since30 } } }),
  ]);
  const body: AdminScoreStatsDTO = {
    roles: ROLES.map((role) => {
      const r = rows.find((x) => x.role === role);
      const n = (k: "rebuilding" | "fair" | "good" | "excellent") => Number(r?.[k] ?? 0);
      return {
        role,
        users: Number(r?.users ?? 0),
        scored: Number(r?.scored ?? 0),
        average: r?.avg != null ? Math.round(r.avg) : null,
        lowConfidence: Number(r?.low ?? 0),
        bands: SCORE_BANDS.map((b) => ({ band: b.band as ScoreBand, count: n(b.band.toLowerCase() as "fair") })),
        buckets: Array.from({ length: 12 }, (_, i) => ({ from: 300 + i * 50, count: Number(buckets.find((x) => x.role === role && x.b === i)?.n ?? 0) })),
      };
    }),
    openAppeals,
    seriousEvents90d: serious,
    events30d,
    model: HTS_MODEL,
  };
  res.json(body);
});

adminScoresRouter.get("/movements", async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
  const since = new Date(Date.now() - days * DAY);
  // From: the last snapshot before the window (or the first inside it, for users scored during it). To: the latest.
  const rows = await prisma.$queryRaw<{ userId: string; from: number; to: number; at: Date }[]>`
    WITH latest AS (
      SELECT DISTINCT ON ("userId") "userId", score, "computedAt" FROM score_snapshots ORDER BY "userId", "computedAt" DESC
    ), before AS (
      SELECT DISTINCT ON ("userId") "userId", score FROM score_snapshots WHERE "computedAt" < ${since} ORDER BY "userId", "computedAt" DESC
    ), firstin AS (
      SELECT DISTINCT ON ("userId") "userId", score FROM score_snapshots WHERE "computedAt" >= ${since} ORDER BY "userId", "computedAt" ASC
    )
    SELECT l."userId", COALESCE(b.score, f.score) AS "from", l.score AS "to", l."computedAt" AS at
    FROM latest l LEFT JOIN before b USING ("userId") LEFT JOIN firstin f USING ("userId")
    WHERE l."computedAt" >= ${since} AND COALESCE(b.score, f.score) <> l.score
    ORDER BY abs(l.score - COALESCE(b.score, f.score)) DESC, l."computedAt" DESC
    LIMIT 25`;
  const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { id: true, name: true, role: true } });
  const items: AdminScoreMovementDTO[] = [];
  for (const r of rows) {
    const u = users.find((x) => x.id === r.userId);
    if (!u) continue;
    const all = await prisma.scoreEvent.findMany({ where: { userId: u.id, voidedAt: null } });
    const recent = all.filter((e) => e.createdAt >= since || e.occurredAt >= since);
    const impacts = eventImpacts(u.role, all, recent.map((e) => e.id));
    const dir = Math.sign(r.to - r.from);
    const top = recent
      .map((e) => ({ e, i: impacts.get(e.id) ?? 0 }))
      .filter((x) => Math.sign(x.i) === dir)
      .sort((a, b) => Math.abs(b.i) - Math.abs(a.i))[0];
    items.push({ user: u, from: r.from, to: r.to, delta: r.to - r.from, at: r.at.toISOString(), topReason: top?.e.reason ?? null });
  }
  res.json({ items, days });
});

adminScoresRouter.get("/appeals", async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(SCORE_APPEAL_STATUSES).optional() }), req.query);
  const rows = await prisma.scoreAppeal.findMany({ where: status ? { status } : {}, include: appealInclude, orderBy: { createdAt: status === "OPEN" ? "asc" : "desc" }, take: 100 });
  const admins = await prisma.admin.findMany({ where: { id: { in: rows.map((r) => r.decidedByAdminId).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
  res.json({ items: rows.map((a) => appealDTO(a, admins.find((x) => x.id === a.decidedByAdminId) ?? null)) });
});

adminScoresRouter.post("/appeals/:id/decide", requirePermission("scores.manage"), async (req, res) => {
  const me = currentAdmin(req);
  const a = await prisma.scoreAppeal.findUnique({ where: { id: param(req, "id") }, include: appealInclude });
  if (!a) throw notFound("Appeal");
  if (a.status !== "OPEN") throw conflict("This appeal has already been decided");
  const input = parse(scoreAppealDecideSchema, req.body);
  const uphold = input.decision === "UPHOLD";
  const correction = input.correction ?? defaultCorrection(a.event.outcome);
  const ev = uphold ? await prisma.scoreEvent.findUniqueOrThrow({ where: { id: a.eventId } }) : null;
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const u = await tx.scoreAppeal.updateMany({ where: { id: a.id, status: "OPEN" }, data: { status: uphold ? "UPHELD" : "REJECTED", decidedAt: now, decidedByAdminId: me.id, decisionNote: input.note } });
    if (!u.count) throw conflict("This appeal has already been decided");
    if (uphold) {
      await tx.scoreEvent.updateMany({ where: { id: a.eventId, voidedAt: null }, data: { voidedAt: now, voidReason: `Appeal ${appealNo(a.seq)} upheld: ${input.note}`.slice(0, 500), voidedByAppealId: a.id } });
      if (correction === "CORRECT" && ev) {
        // The corrected event takes the original's place (same date and weight), at the best outcome.
        await tx.scoreEvent.create({
          data: {
            userId: ev.userId, role: ev.role, category: ev.category, outcome: 1, weight: ev.weight, occurredAt: ev.occurredAt,
            sourceTable: ev.sourceTable, sourceId: `${ev.sourceId}:appeal:${a.id}`, reason: correctedReason(ev.reason, appealNo(a.seq)).slice(0, 300), recordedByAdminId: me.id,
          },
        });
      }
    }
    await recordAudit(tx, req, {
      action: uphold ? "score.appeal.uphold" : "score.appeal.reject",
      targetType: "user",
      targetId: a.userId,
      targetLabel: `${appealNo(a.seq)} · ${a.user.name} · ${a.event.reason}`,
      reason: uphold ? correction : null,
      note: input.note,
    });
  });
  if (uphold) await refreshUser(a.userId);
  await notify({
    userId: a.userId,
    type: uphold ? "score.appeal.upheld" : "score.appeal.rejected",
    title: uphold ? `Appeal ${appealNo(a.seq)} upheld: ${correction === "CORRECT" ? "the event was corrected" : "the event no longer counts"}` : `Appeal ${appealNo(a.seq)} not upheld`,
    body: `${a.event.reason}. ${input.note}`.slice(0, 300),
    link: a.user.role === "TENANT" ? "/hometrust" : "/dashboard#hometrust",
  });
  const fresh = await prisma.scoreAppeal.findUniqueOrThrow({ where: { id: a.id }, include: appealInclude });
  res.json(appealDTO(fresh, { id: me.id, name: me.name }));
});

adminScoresRouter.get("/users/:id", async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: param(req, "id") }, select: { id: true, role: true, trustScoreAt: true } });
  if (!u) throw notFound("User");
  if (!u.trustScoreAt) await refreshUser(u.id);
  const [score, history, rows, appeals] = await Promise.all([
    currentScore(u.id, u.role),
    scoreHistory(u.id),
    prisma.scoreEvent.findMany({ where: { userId: u.id, OR: [{ voidReason: null }, { voidReason: { not: "The invoice was paid later" } }] }, orderBy: { occurredAt: "desc" }, take: 100, include: { appeals: { select: { id: true, seq: true, status: true, createdAt: true } } } }),
    prisma.scoreAppeal.findMany({ where: { userId: u.id }, include: appealInclude, orderBy: { createdAt: "desc" } }),
  ]);
  const body: AdminUserScoresDTO = { score, history, events: await eventDTOs(u.id, u.role, rows), appeals: appeals.map((a) => appealDTO(a)) };
  res.json(body);
});

adminScoresRouter.post("/users/:id/serious-events", requirePermission("scores.serious"), async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: param(req, "id") }, select: { id: true, name: true, role: true } });
  if (!u) throw notFound("User");
  const me = currentAdmin(req);
  const input = parse(seriousEventInputSchema, req.body);
  const kind = SERIOUS_EVENT_KINDS[input.kind];
  await prisma.$transaction(async (tx) => {
    await tx.scoreEvent.create({
      data: {
        userId: u.id, role: u.role, category: "SERIOUS", outcome: 0, severity: input.severity, occurredAt: new Date(`${input.occurredOn}T00:00:00Z`),
        sourceTable: "admin", sourceId: randomUUID(), reason: `${kind.label}: ${input.reason}`.slice(0, 300), recordedByAdminId: me.id,
      },
    });
    await recordAudit(tx, req, { action: "score.serious_event", targetType: "user", targetId: u.id, targetLabel: u.name, reason: input.kind, note: `Severity ${input.severity} · ${input.occurredOn} · ${input.reason}`.slice(0, 1000) });
  });
  await refreshUser(u.id);
  await notify({
    userId: u.id,
    type: "score.serious_event",
    title: "HomeLedger recorded a serious event on your HomeTrust score",
    body: `${kind.label}. Contact support if you think this is wrong.`,
    link: u.role === "TENANT" ? "/hometrust" : "/dashboard#hometrust",
  });
  res.status(201).json({ ok: true });
});
