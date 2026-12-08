/**
 * HomeTrust engine (whiteboard formula, model hts-1.0). Pure: no database, no clock except `now`.
 *
 *   1. Event weight       w = weight · 0.5^(age_months / 12)
 *   2. Category score     s = (Σ(w·x) + k·0.60) / (Σw + k)        k = 3
 *   3. Confidence         conf = 1 − e^(−Σw / 6)
 *   4. Weighted average   A = Σ(W_c · s_c)
 *   5. Weighted geometric G = Π(max(s_c, 0.02) ^ W_c)
 *   6. Blend              raw = 0.7·A + 0.3·G
 *   7. Serious events     P = min(0.5, Σ severity · 0.5^(age_months / 36))
 *   8. Final              HTS = clamp(round(300 + 600 · raw · (1 − P) + trend), 300, 900)
 *
 * trend = clamp(40 · (A_last3 − A_prev9), −20, 20), each window using only its own events with the same
 * category math; 0 unless both windows have events (so a quiet spell isn't a penalty).
 */
import { HTS_MODEL, scoreBandOf, type ScoreBand, type ScoreCategory } from "../../contracts";
import type { Role } from "../../contracts";

export interface EngineEvent {
  id?: string;
  category: ScoreCategory;
  outcome: number;
  weight: number;
  severity: number | null;
  occurredAt: Date;
}

export interface CategoryResult {
  category: ScoreCategory;
  weight: number;
  s: number;
  weightSum: number;
  events: number;
}

export interface EngineResult {
  score: number;
  /** Before rounding and clamping, for per-event impact. */
  exact: number;
  band: ScoreBand;
  confidence: number;
  A: number;
  G: number;
  raw: number;
  P: number;
  trend: number;
  categories: CategoryResult[];
}

const MONTH_MS = 30.4375 * 86_400_000;
const ageMonths = (t: Date, now: Date) => Math.max(0, (now.getTime() - t.getTime()) / MONTH_MS);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

type Model = typeof HTS_MODEL;

function categories(role: Role, events: EngineEvent[], now: Date, model: Model): CategoryResult[] {
  return model.roles[role].map((c) => {
    let sw = 0;
    let swx = 0;
    let n = 0;
    for (const e of events) {
      if (e.category !== c.category) continue;
      const w = e.weight * Math.pow(0.5, ageMonths(e.occurredAt, now) / model.halfLifeMonths);
      sw += w;
      swx += w * clamp(e.outcome, 0, 1);
      n++;
    }
    const s = (swx + model.priorK * model.prior) / (sw + model.priorK);
    return { category: c.category, weight: c.weight, s, weightSum: sw, events: n };
  });
}

const average = (cats: CategoryResult[]) => cats.reduce((a, c) => a + c.weight * c.s, 0);

export function computeScore(role: Role, events: EngineEvent[], now = new Date(), model: Model = HTS_MODEL): EngineResult {
  const normal = events.filter((e) => e.category !== "SERIOUS");
  const cats = categories(role, normal, now, model);
  const A = average(cats);
  const G = cats.reduce((g, c) => g * Math.pow(Math.max(c.s, model.geoFloor), c.weight), 1);
  const raw = model.blendA * A + (1 - model.blendA) * G;

  const P = Math.min(
    model.seriousCap,
    events
      .filter((e) => e.category === "SERIOUS" && e.severity)
      .reduce((p, e) => p + (e.severity ?? 0) * Math.pow(0.5, ageMonths(e.occurredAt, now) / model.seriousHalfLifeMonths), 0),
  );

  const last3 = normal.filter((e) => ageMonths(e.occurredAt, now) < 3);
  const prev9 = normal.filter((e) => {
    const a = ageMonths(e.occurredAt, now);
    return a >= 3 && a < 12;
  });
  const trend =
    last3.length && prev9.length
      ? clamp(model.trendGain * (average(categories(role, last3, now, model)) - average(categories(role, prev9, now, model))), -model.trendCap, model.trendCap)
      : 0;

  const totalW = cats.reduce((a, c) => a + c.weightSum, 0);
  const confidence = 1 - Math.exp(-totalW / model.confidenceScale);
  const exact = 300 + 600 * raw * (1 - P) + trend;
  const score = clamp(Math.round(exact), 300, 900);
  return { score, exact, band: scoreBandOf(score), confidence, A, G, raw, P, trend, categories: cats };
}

/** Points each event adds to (or takes off) today's score: score with it minus score without it. */
export function eventImpacts(role: Role, events: EngineEvent[], ids: string[], now = new Date()): Map<string, number> {
  const base = computeScore(role, events, now).exact;
  const out = new Map<string, number>();
  for (const id of ids) {
    const without = computeScore(role, events.filter((e) => e.id !== id), now).exact;
    out.set(id, Math.round((base - without) * 10) / 10);
  }
  return out;
}
