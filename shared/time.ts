/**
 * Africa/Nairobi is UTC+03:00 all year (no daylight saving). Day boundaries are Nairobi midnight.
 * Shared by the Worker and the app so both agree on what "today" is.
 */
export const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** YYYY-MM-DD of the Nairobi calendar day containing ms. */
export function nairobiDate(ms: number): string {
  return new Date(ms + NAIROBI_OFFSET_MS).toISOString().slice(0, 10);
}

/** Hour of day 0-23 in Nairobi. */
export function nairobiHour(ms: number): number {
  return new Date(ms + NAIROBI_OFFSET_MS).getUTCHours();
}

/** HH:MM in Nairobi. */
export function nairobiTime(ms: number): string {
  return new Date(ms + NAIROBI_OFFSET_MS).toISOString().slice(11, 16);
}

export function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const t = Date.parse(`${date}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === date;
}

/** [start, end) in UTC ms for a Nairobi calendar day. */
export function nairobiDayBounds(date: string): { start: number; end: number } {
  if (!isValidDate(date)) throw new Error(`invalid date ${date}`);
  const start = Date.parse(`${date}T00:00:00Z`) - NAIROBI_OFFSET_MS;
  return { start, end: start + DAY_MS };
}

/** Adds whole days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Days from `from` to `to` inclusive. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}
