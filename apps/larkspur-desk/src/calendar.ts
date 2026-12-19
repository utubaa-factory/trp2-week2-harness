/** Larkspur's packing calendar: Irish local time, ISO weeks, and which box a change can still reach. */

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
const DAYS: Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const MS_DAY = 86_400_000;

/** delivery day → cutoff (weekday and minutes after midnight, local). */
export type Cutoffs = { tz: string; byDay: Partial<Record<Weekday, { day: Weekday; minutes: number }>> };

export function parseCutoffs(r: { cutoffs?: Record<string, string>; tz?: string } | undefined): Cutoffs {
  const byDay: Cutoffs['byDay'] = {};
  for (const [d, v] of Object.entries(r?.cutoffs ?? {})) {
    const m = /^\s*(mon|tue|wed|thu|fri|sat|sun)\w*\s+(\d{1,2}):(\d{2})/i.exec(v);
    const key = d.slice(0, 3).toLowerCase() as Weekday;
    if (m && DAYS.includes(key)) byDay[key] = { day: m[1]!.toLowerCase() as Weekday, minutes: Number(m[2]) * 60 + Number(m[3]) };
  }
  return { tz: r?.tz || 'Europe/Dublin', byDay };
}

/** Local date parts of a UTC instant in a time zone. */
export function dublinParts(utc: string, tz = 'Europe/Dublin') {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(utc)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: String(p.weekday).slice(0, 3).toLowerCase() as Weekday };
}

const dayIndex = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7; // mon = 0
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * MS_DAY).toISOString().slice(0, 10);

/** ISO 8601 week name, e.g. 2026-W11. */
export function isoWeek(date: string): string {
  const thursday = addDays(date, 3 - dayIndex(date));
  const year = Number(thursday.slice(0, 4));
  const week = 1 + Math.floor((Date.parse(`${thursday}T00:00:00Z`) - Date.parse(`${year}-01-01T00:00:00Z`)) / (7 * MS_DAY));
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** Monday of an ISO week. */
export function weekMonday(week: string): string {
  const m = /^(\d{4})-W(\d{2})$/.exec(week);
  if (!m) throw new Error(`not an ISO week: ${week}`);
  const jan4 = `${m[1]}-01-04`;
  return addDays(addDays(jan4, -dayIndex(jan4)), (Number(m[2]) - 1) * 7);
}

export const addWeeks = (week: string, n: number) => isoWeek(addDays(weekMonday(week), n * 7));

/**
 * The first box on `deliveryDay` that a change made at `nowUtc` can still reach: a box whose
 * cutoff has passed is closed, so the change applies to the following week (Declan).
 */
export function nextOpenBox(deliveryDay: Weekday, nowUtc: string, c: Cutoffs): { week: string; deliveryDate: string; cutoffPassedThisWeek: boolean } {
  const now = dublinParts(nowUtc, c.tz);
  const nowMin = now.hour * 60 + now.minute;
  const cut = c.byDay[deliveryDay];
  const target = DAYS.indexOf(deliveryDay);
  // This week's delivery date (ISO week of now), then step forward while its cutoff has passed.
  let delivery = addDays(now.date, target - dayIndex(now.date));
  let first = true;
  let passedThisWeek = false;
  for (;;) {
    const back = cut ? (DAYS.indexOf(deliveryDay) - DAYS.indexOf(cut.day) + 7) % 7 || 7 : 0;
    const cutDate = addDays(delivery, -back);
    const closed = delivery < now.date || cutDate < now.date || (cutDate === now.date && cut !== undefined && nowMin >= cut.minutes) || (!cut && delivery <= now.date);
    if (!closed) return { week: isoWeek(delivery), deliveryDate: delivery, cutoffPassedThisWeek: passedThisWeek };
    if (first) passedThisWeek = true;
    first = false;
    delivery = addDays(delivery, 7);
  }
}
