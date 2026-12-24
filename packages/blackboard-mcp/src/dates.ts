/**
 * Dates as contracts and statutes write them. A date is held as "2027-06-30" and written
 * back the way its source wrote it. Plain calendar arithmetic; it knows nothing about
 * public holidays or court rules on counting days. No dependencies.
 */

const FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MON = "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";

// 30 June 2027 · 30th day of June, 2027 · June 30, 2027 · 2027-06-30 · 30/06/2027
const DMY = `\\d{1,2}(?:st|nd|rd|th)?\\s+(?:day\\s+)?(?:of\\s+)?(?:${MON})\\.?,?\\s+\\d{4}`;
const MDY = `(?:${MON})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}`;
const YMD = `\\d{4}-\\d{2}-\\d{2}`;
const NUMERIC = `\\d{1,2}[/.]\\d{1,2}[/.]\\d{4}`;
/** Matches a full date. No capturing groups, so it can sit inside another pattern. */
export const DATE_SRC = `(?:${DMY}|${MDY}|${YMD}|${NUMERIC})`;
const PARTIAL = `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:day\\s+)?(?:of\\s+)?(?:${MON})\\b|\\b(?:${MON})\\.?\\s+\\d{1,2}\\b`;

const pad = (n: number) => String(n).padStart(2, "0");

function iso(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

const month = (s: string) => FULL.findIndex(f => f.toLowerCase().startsWith(s.toLowerCase().replace(".", "").slice(0, 3))) + 1;

export const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && iso(+v.slice(0, 4), +v.slice(5, 7), +v.slice(8)) !== null;

/** Read a date. Null when it isn't one, or when it could be read two ways: 05/06/2027 is 5 June or 6 May. */
export function parseDate(text: string): string | null {
  const s = text.trim();
  let m = new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:day\\s+)?(?:of\\s+)?(${MON})\\.?,?\\s+(\\d{4})$`, "i").exec(s);
  if (m) return iso(+m[3], month(m[2]), +m[1]);
  m = new RegExp(`^(${MON})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})$`, "i").exec(s);
  if (m) return iso(+m[3], month(m[1]), +m[2]);
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(s);
  if (m) {
    const [a, b, y] = [+m[1], +m[2], +m[3]];
    if (a > 12) return iso(y, b, a);
    if (b > 12) return iso(y, a, b);
    return a === b ? iso(y, a, b) : null;
  }
  return null;
}

const ordinal = (d: number) => (d % 100 >= 11 && d % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][d % 10] ?? "th");

/** Write a date the way `like` is written. Without `like`: 1 April 2027. */
export function formatDate(date: string, like?: string): string {
  const [y, mo, d] = [+date.slice(0, 4), +date.slice(5, 7), +date.slice(8)];
  const name = (sample: string) => (sample.replace(".", "").length <= 4 && sample.toLowerCase() !== FULL[month(sample) - 1].toLowerCase() ? FULL[mo - 1].slice(0, 3) : FULL[mo - 1]);
  const s = like?.trim() ?? "";
  let m = new RegExp(`^\\d{1,2}(st|nd|rd|th)?(\\s+(?:day\\s+)?(?:of\\s+)?)(${MON})(\\.?,?\\s+)\\d{4}$`, "i").exec(s);
  if (m) return `${d}${m[1] ? ordinal(d) : ""}${m[2]}${name(m[3])}${m[4]}${y}`;
  m = new RegExp(`^(${MON})(\\.?\\s+)\\d{1,2}(st|nd|rd|th)?(,?\\s+)\\d{4}$`, "i").exec(s);
  if (m) return `${name(m[1])}${m[2]}${d}${m[3] ? ordinal(d) : ""}${m[4]}${y}`;
  if (/^\d{4}-/.test(s)) return date;
  const n = /^(\d{1,2})([/.])(\d{1,2})[/.]\d{4}$/.exec(s);
  if (n) return +n[3] > 12 ? `${pad(mo)}${n[2]}${pad(d)}${n[2]}${y}` : `${pad(d)}${n[2]}${pad(mo)}${n[2]}${y}`;
  return `${d} ${FULL[mo - 1]} ${y}`;
}

export interface DateToken { start: number; end: number; text: string; date: string | null }

/** Every full date in a text, with where it is. */
export function datesIn(text: string): DateToken[] {
  return [...text.matchAll(new RegExp(`(?<![\\w/.-])${DATE_SRC}(?![\\w/-])`, "gi"))].map(m => ({ start: m.index!, end: m.index! + m[0].length, text: m[0], date: parseDate(m[0]) }));
}

/** Where dates sit, including ones with no year, so the 30 of "30 June" is never taken for a number of days. */
export function dateSpans(text: string): Array<[number, number]> {
  const spans = datesIn(text).map(t => [t.start, t.end] as [number, number]);
  for (const m of text.matchAll(new RegExp(PARTIAL, "g"))) spans.push([m.index!, m.index! + m[0].length]);
  return spans;
}

const whole = (n: number, what: string) => { if (!Number.isInteger(n)) throw new Error(`${n} is not a whole number of ${what}`); return n; };

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + whole(n, "days") * 86400000).toISOString().slice(0, 10);
}

/** Months later, or earlier. A day the month doesn't have becomes its last day: 31 March less one month is 28 February. */
export function addMonths(date: string, n: number): string {
  const [y, m, d] = [+date.slice(0, 4), +date.slice(5, 7) - 1 + whole(n, "months"), +date.slice(8)];
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
