const DAY_MS = 86_400_000;

function utcDay(isoOrDate: string): number {
  const d = new Date(isoOrDate.length === 10 ? `${isoOrDate}T00:00:00Z` : isoOrDate);
  if (Number.isNaN(d.getTime())) throw new Error(`bad date: ${isoOrDate}`);
  return Math.floor(d.getTime() / DAY_MS);
}

/** Days since delivery in UTC calendar days; the delivery day is day 0. Uses virtual time only. */
export function dayIndex(deliveredOn: string, virtualNow: string): number {
  return utcDay(virtualNow) - utcDay(deliveredOn);
}

/** "MM-DD" of a date, in UTC. */
export function monthDay(isoOrDate: string): string {
  return new Date(utcDay(isoOrDate) * DAY_MS).toISOString().slice(5, 10);
}
