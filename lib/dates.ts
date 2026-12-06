/**
 * Calendar dates for billing. Postgres DATE columns come back as UTC midnight, so a "day" here is
 * a Date at 00:00 UTC. "Today" is the calendar date in India (Asia/Kolkata, UTC+5:30, no DST).
 */
const IST_OFFSET_MS = 330 * 60_000;
export const DAY_MS = 86_400_000;

export function istToday(now = new Date()): Date {
  const t = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
}
export const ymd = (d: Date) => d.toISOString().slice(0, 10);
export const ym = (d: Date) => d.toISOString().slice(0, 7);
export const utcDay = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
export const daysBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / DAY_MS);
export const monthStart = (d: Date) => utcDay(d.getUTCFullYear(), d.getUTCMonth(), 1);
export const monthEnd = (d: Date) => utcDay(d.getUTCFullYear(), d.getUTCMonth() + 1, 0);
export const daysInMonth = (d: Date) => monthEnd(d).getUTCDate();
export const addMonths = (d: Date, n: number) => utcDay(d.getUTCFullYear(), d.getUTCMonth() + n, 1);
/** Whole years from a to b (anniversary based). */
export function fullYears(a: Date, b: Date): number {
  let y = b.getUTCFullYear() - a.getUTCFullYear();
  if (b.getUTCMonth() < a.getUTCMonth() || (b.getUTCMonth() === a.getUTCMonth() && b.getUTCDate() < a.getUTCDate())) y -= 1;
  return Math.max(0, y);
}
export const minDate = (a: Date, b: Date) => (a < b ? a : b);
export const maxDate = (a: Date, b: Date) => (a > b ? a : b);
