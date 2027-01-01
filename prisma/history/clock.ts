/**
 * A movable clock for the history seed. Import it before anything else: it swaps the global Date for one that runs
 * at an offset from real time, so the app's own code (routes, billing, scores, notifications, Prisma's @default(now()))
 * records every change "back then". Time keeps flowing between moves, so anything that measures elapsed time still works.
 */
const RealDate = Date;
let offsetMs = 0;
let moved = false;

class SeedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + offsetMs);
    else super(...(args as [string | number | Date]));
  }
  static override now() {
    return RealDate.now() + offsetMs;
  }
}
(globalThis as { Date: DateConstructor }).Date = SeedDate as unknown as DateConstructor;

/** Real time now (not the seed's clock). */
export const realNow = () => new RealDate(RealDate.now());

/** Moves the clock to `at`. It only ever moves forward, and never past real time. */
export function setNow(at: Date) {
  const target = Math.min(at.getTime(), RealDate.now());
  const next = target - RealDate.now();
  if (moved && next < offsetMs) return; // never backwards
  offsetMs = next;
  moved = true;
}

/** Back to real time. */
export function resetClock() {
  offsetMs = 0;
  moved = false;
}

const IST_MS = 330 * 60_000;

/** An India-time wall clock moment on a calendar day (the day as a UTC-midnight Date, like lib/dates). */
export function istAt(day: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return new RealDate(day.getTime() + (h * 60 + m) * 60_000 - IST_MS);
}
