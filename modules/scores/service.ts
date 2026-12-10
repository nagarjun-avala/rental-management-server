/**
 * HomeTrust service: derive new events, recompute a user's score, keep users.trustScore in step and save a
 * snapshot when the score changes. refreshScores() is what other modules call after a change that may move a
 * score; it never throws (a scoring hiccup must not fail the request that triggered it).
 */
import type { Role, ScoreAppeal, ScoreEvent } from "../../generated/prisma/client";
import {
  appealNo,
  categoryLabel,
  HTS_MODEL,
  scoreBandOf,
  type CategoryModel,
  type ScoreAppealDTO,
  type ScoreDTO,
  type ScoreEventDTO,
  type ScoreHistoryDTO,
} from "../../contracts";
import { config } from "../../config";
import { cached, invalidateNamespace } from "../../lib/cache";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { computeScore, eventImpacts, type EngineEvent, type EngineResult } from "./engine";
import { syncUserEvents } from "./events";
import { voidStaleTrustEvents } from "./trust-events";

const DAY = 86_400_000;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

const toEngine = (e: Pick<ScoreEvent, "id" | "category" | "outcome" | "weight" | "severity" | "occurredAt">): EngineEvent => ({
  id: e.id, category: e.category, outcome: e.outcome, weight: e.weight, severity: e.severity, occurredAt: e.occurredAt,
});

export function liveEvents(userId: string) {
  return prisma.scoreEvent.findMany({ where: { userId, voidedAt: null }, orderBy: { occurredAt: "desc" } });
}

/**
 * Voids events whose source changed after they were written: invoices voided later, and "not paid 30 days"
 * events for invoices that were paid after all (the paid event then records the real lateness).
 */
async function voidUndone(userId: string) {
  const invoiceEvents = await prisma.scoreEvent.findMany({ where: { userId, voidedAt: null, sourceTable: "rent_invoices" }, select: { id: true, sourceId: true } });
  if (!invoiceEvents.length) return;
  const invId = (s: string) => s.split(":")[0]!;
  const invoices = await prisma.rentInvoice.findMany({ where: { id: { in: invoiceEvents.map((e) => invId(e.sourceId)) }, status: { in: ["VOID", "PAID"] } }, select: { id: true, status: true } });
  const status = new Map(invoices.map((v) => [v.id, v.status]));
  for (const e of invoiceEvents) {
    const st = status.get(invId(e.sourceId));
    const reason = st === "VOID" ? "The invoice was voided" : st === "PAID" && e.sourceId.includes(":unpaid") ? "The invoice was paid later" : null;
    if (reason) await prisma.scoreEvent.updateMany({ where: { id: e.id, voidedAt: null }, data: { voidedAt: new Date(), voidReason: reason } });
  }
}

/** Voids a listing's takedown events (an admin restored it, so the takedown no longer counts). */
export async function voidTakedownEvents(listingId: string) {
  await prisma.scoreEvent.updateMany({
    where: { sourceTable: "listings", sourceId: { startsWith: `${listingId}:takedown:` }, voidedAt: null },
    data: { voidedAt: new Date(), voidReason: "HomeLedger restored the listing" },
  });
}

function toDTO(userId: string, role: Role, r: EngineResult, computedAt: Date, change3m: number | null): ScoreDTO {
  const models = HTS_MODEL.roles[role] as readonly CategoryModel[];
  return {
    userId,
    role,
    score: r.score,
    band: r.band,
    confidence: r3(r.confidence),
    lowConfidence: r.confidence < HTS_MODEL.lowConfidence,
    trend: Math.round(r.trend),
    seriousPenalty: r3(r.P),
    change3m,
    categories: r.categories.map((c) => {
      const m = models.find((x) => x.category === c.category)!;
      return {
        category: c.category,
        label: m.label,
        weightPct: Math.round(m.weight * 100),
        value: Math.round(c.s * 100),
        weightSum: r3(c.weightSum),
        events: c.events,
        ready: m.readyInPhase <= 5,
        readyInPhase: m.readyInPhase,
        tip: m.tip,
      };
    }),
    modelVersion: HTS_MODEL.version,
    computedAt: computedAt.toISOString(),
  };
}

/** Recomputes from recorded events (no deriving). Saves a snapshot when the score or confidence moved. */
export async function recomputeUser(userId: string, now = new Date()): Promise<ScoreDTO | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
  if (!user) return null;
  const events = await liveEvents(userId);
  const r = computeScore(user.role, events.map(toEngine), now);
  const last = await prisma.scoreSnapshot.findFirst({ where: { userId }, orderBy: { computedAt: "desc" } });
  if (!last || last.score !== r.score || Math.abs(last.confidence - r.confidence) >= 0.02 || last.modelVersion !== HTS_MODEL.version) {
    const dto = toDTO(userId, user.role, r, now, null);
    await prisma.scoreSnapshot.create({
      data: {
        userId, role: user.role, score: r.score, confidence: r.confidence, band: r.band, modelVersion: HTS_MODEL.version, computedAt: now,
        breakdown: { A: r3(r.A), G: r3(r.G), raw: r3(r.raw), P: r3(r.P), trend: r3(r.trend), categories: dto.categories.map((c) => ({ category: c.category, s: c.value / 100, weightSum: c.weightSum, events: c.events })) },
      },
    });
  }
  await prisma.user.update({ where: { id: userId }, data: { trustScore: r.score, trustConfidence: r.confidence, trustScoreAt: now } });
  await invalidateScores(userId);
  const old = await prisma.scoreSnapshot.findFirst({ where: { userId, computedAt: { lte: new Date(now.getTime() - 90 * DAY) } }, orderBy: { computedAt: "desc" } });
  return toDTO(userId, user.role, r, now, old ? r.score - old.score : null);
}

/** Derive new events, then recompute. */
export async function refreshUser(userId: string, now = new Date()) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!user) return null;
  const added = await syncUserEvents(userId, user.role, now);
  await voidUndone(userId);
  await voidStaleTrustEvents(userId);
  const score = await recomputeUser(userId, now);
  return { added, score };
}

/**
 * Backfill only: replays the last 11 month-ends from event dates (events that had happened by then, decayed to
 * then) and saves those snapshots, so the 12-month chart has history on day one. Skips users who already have
 * snapshots older than a month.
 */
export async function backfillHistory(userId: string, now = new Date()) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!user) return 0;
  const old = await prisma.scoreSnapshot.count({ where: { userId, computedAt: { lt: new Date(now.getTime() - 30 * DAY) } } });
  if (old) return 0;
  const events = (await liveEvents(userId)).map(toEngine);
  if (!events.length) return 0;
  const first = Math.min(...events.map((e) => e.occurredAt.getTime()));
  let prev: number | null = null;
  let n = 0;
  for (let i = 11; i >= 1; i--) {
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1) - 1);
    if (at.getTime() < first) continue;
    const r = computeScore(user.role, events.filter((e) => e.occurredAt <= at), at);
    if (r.score === prev) continue;
    prev = r.score;
    await prisma.scoreSnapshot.create({
      data: { userId, role: user.role, score: r.score, confidence: r.confidence, band: r.band, modelVersion: HTS_MODEL.version, computedAt: at, breakdown: { A: r3(r.A), G: r3(r.G), raw: r3(r.raw), P: r3(r.P), trend: r3(r.trend), replayed: true } },
    });
    n++;
  }
  return n;
}

/** Call after any change that may move someone's score. Never throws. */
export async function refreshScores(...userIds: (string | null | undefined)[]) {
  for (const id of new Set(userIds.filter((x): x is string => !!x))) {
    try {
      await refreshUser(id);
    } catch (err) {
      logger.warn({ err, userId: id }, "HomeTrust refresh failed");
    }
  }
}

/** Each user's displayed score is cached under its own namespace; recording or voiding events clears it. */
const scoreNs = (userId: string) => `score:${userId}`;

/** Call after a user's score events change outside refreshUser(). Never throws. */
export function invalidateScores(...userIds: (string | null | undefined)[]) {
  return invalidateNamespace(...new Set(userIds.filter((x): x is string => !!x).map(scoreNs)));
}

/**
 * Score for display, with the 3-month change from snapshots. Served from a short cache (CACHE_SCORE_TTL_SECONDS)
 * that refreshUser()/recomputeUser() clear whenever events are recorded or voided; on a miss it is computed from
 * the live events. Pass now to compute for a given moment (no cache).
 */
export async function currentScore(userId: string, role: Role, now?: Date): Promise<ScoreDTO> {
  if (now) return computeCurrentScore(userId, role, now);
  return (await cached(`dto:${role}`, config.CACHE_SCORE_TTL_SECONDS, () => computeCurrentScore(userId, role, new Date()), scoreNs(userId))).value;
}

async function computeCurrentScore(userId: string, role: Role, now: Date): Promise<ScoreDTO> {
  const events = await liveEvents(userId);
  const r = computeScore(role, events.map(toEngine), now);
  const old = await prisma.scoreSnapshot.findFirst({ where: { userId, computedAt: { lte: new Date(now.getTime() - 90 * DAY) } }, orderBy: { computedAt: "desc" } });
  return toDTO(userId, role, r, now, old ? r.score - old.score : null);
}

/** Last 12 months, one point per month: the latest snapshot at or before that month's end. */
export async function scoreHistory(userId: string, now = new Date()): Promise<ScoreHistoryDTO> {
  const snaps = await prisma.scoreSnapshot.findMany({ where: { userId }, orderBy: { computedAt: "asc" }, select: { score: true, computedAt: true } });
  const points: ScoreHistoryDTO["points"] = [];
  for (let i = 11; i >= 0; i--) {
    const end = i === 0 ? now : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1));
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7);
    let s: number | null = null;
    for (const x of snaps) if (x.computedAt <= end) s = x.score;
    points.push({ month, score: s });
  }
  return { points };
}

type EventRow = ScoreEvent & { appeals?: Pick<ScoreAppeal, "id" | "seq" | "status" | "createdAt">[] };

export async function eventDTOs(userId: string, role: Role, rows: EventRow[], now = new Date()): Promise<ScoreEventDTO[]> {
  const all = (await liveEvents(userId)).map(toEngine);
  const impacts = eventImpacts(role, all, rows.filter((r) => !r.voidedAt).map((r) => r.id), now);
  return rows.map((e) => {
    const a = [...(e.appeals ?? [])].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0];
    return {
      id: e.id,
      category: e.category,
      categoryLabel: categoryLabel(e.category),
      outcome: e.outcome,
      weight: e.weight,
      severity: e.severity,
      occurredAt: e.occurredAt.toISOString(),
      reason: e.reason,
      impact: e.voidedAt ? 0 : (impacts.get(e.id) ?? 0),
      voidedAt: e.voidedAt?.toISOString() ?? null,
      voidReason: e.voidReason,
      appeal: a ? { id: a.id, no: appealNo(a.seq), status: a.status } : null,
    };
  });
}

export const appealInclude = {
  event: { select: { id: true, category: true, reason: true, occurredAt: true, outcome: true } },
  user: { select: { id: true, name: true, email: true, role: true } },
} as const;

type AppealRow = ScoreAppeal & {
  event: Pick<ScoreEvent, "id" | "category" | "reason" | "occurredAt" | "outcome">;
  user?: { id: string; name: string; email: string; role: Role };
};

export function appealDTO(a: AppealRow, decidedBy?: { id: string; name: string } | null): ScoreAppealDTO {
  return {
    id: a.id,
    no: appealNo(a.seq),
    status: a.status,
    statement: a.statement,
    decisionNote: a.decisionNote,
    createdAt: a.createdAt.toISOString(),
    decidedAt: a.decidedAt?.toISOString() ?? null,
    event: { id: a.event.id, category: a.event.category, categoryLabel: categoryLabel(a.event.category), reason: a.event.reason, occurredAt: a.event.occurredAt.toISOString(), outcome: a.event.outcome },
    ...(a.user ? { user: a.user } : {}),
    ...(decidedBy !== undefined ? { decidedBy } : {}),
  };
}

export { scoreBandOf };
