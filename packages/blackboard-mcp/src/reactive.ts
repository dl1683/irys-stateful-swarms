/**
 * Reactive memory: values that follow their source, and conclusions that recompute.
 *
 * A fact can name the value it states ("free_shipping_min" = 50). When its witness
 * breaks, the value is read again from the same line of the source. If the line is
 * still there with a new value, the fact is revised in place instead of going stale.
 *
 * A conclusion can carry a rule over named values ("cart >= free_shipping_min").
 * When a value it uses changes, the rule runs again. If the result is the same, the
 * conclusion still holds and nothing downstream is disturbed. If it differs, the
 * conclusion is rewritten from its stated outcomes, and what rests on it is put at risk.
 *
 * No model calls.
 */
import type { Blackboard, Entry, Scalar, Rule } from "./types.js";
import { DATE_SRC, addDays, addMonths, dateSpans, datesIn, daysBetween, formatDate, isDate, parseDate } from "./dates.js";


const nowIso = () => new Date().toISOString();

// ── Numbers ───────────────────────────────────────────────────────────

const NUM_TOKEN = /-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g;

// Statutes and contracts write small numbers as words: "five years", "forty-eight hours".
const UNITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SMALL_WORD = `(?:(?:${TENS.slice(2).join("|")})(?:[- ](?:${UNITS.slice(1, 10).join("|")}))?|${UNITS.join("|")})`;
const NUM_WORD = `(?:(?:${UNITS.slice(1, 10).join("|")})\\s+hundred(?:\\s+(?:and\\s+)?${SMALL_WORD})?|${SMALL_WORD})`;
// "sixty (60) days": the number in words that contracts put before the figure.
const WORD_BEFORE = new RegExp(`\\b(${NUM_WORD})(\\s*\\()$`, "i");
const UNIT_WORDS = "year|month|week|day|hour|minute|employee|worker|time|instalment|installment";
const NUM_WORD_RE = new RegExp(`\\b${NUM_WORD}\\b`, "gi");

function wordToNumber(w: string): number | null {
  const h = /^(\w+)\s+hundred(?:\s+(?:and\s+)?(.+))?$/i.exec(w.trim());
  if (h) {
    const u = UNITS.indexOf(h[1].toLowerCase()), rest = h[2] ? wordToNumber(h[2]) : 0;
    return u >= 1 && u <= 9 && rest !== null && rest < 100 ? u * 100 + rest : null;
  }
  const parts = w.toLowerCase().split(/[- ]/);
  if (parts.length === 1) {
    const u = UNITS.indexOf(parts[0]);
    if (u >= 0) return u;
    const t = TENS.indexOf(parts[0]);
    return t >= 2 ? t * 10 : null;
  }
  const t = TENS.indexOf(parts[0]), u = UNITS.indexOf(parts[1]);
  return t >= 2 && u >= 1 && u <= 9 ? t * 10 + u : null;
}

function numberToWord(n: number, like = "and"): string | null {
  if (!Number.isInteger(n) || n < 0 || n > 999) return null;
  if (n >= 100) {
    const joiner = /hundred\s+(?!and\b)\w/i.test(like) ? " " : " and ";
    return `${UNITS[Math.floor(n / 100)]} hundred${n % 100 ? joiner + numberToWord(n % 100) : ""}`;
  }
  if (n < 20) return UNITS[n];
  return TENS[Math.floor(n / 10)] + (n % 10 ? "-" + UNITS[n % 10] : "");
}

export function toNumber(s: string): number | null {
  const w = wordToNumber(s.trim());
  if (w !== null) return w;
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) && s.trim() !== "" ? n : null;
}

const same = (a: unknown, b: unknown) =>
  typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-9 : String(a).toLowerCase() === String(b).toLowerCase();

/** Write `n` the way `like` was written: same decimals, same thousands commas. */
function formatLike(n: number, like: string): string {
  if (wordToNumber(like) !== null) {
    const w = numberToWord(n, like);
    if (w) return /^[A-Z]/.test(like) ? w[0].toUpperCase() + w.slice(1) : w;
  }
  const decimals = like.includes(".") ? like.split(".")[1].length : (Number.isInteger(n) ? 0 : String(n).split(".")[1]?.length ?? 0);
  let s = n.toFixed(decimals);
  if (like.includes(",")) {
    const [i, d] = s.split(".");
    s = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (d !== undefined ? "." + d : "");
  }
  return s;
}

export function formatValue(v: Scalar | boolean): string {
  if (isDate(v)) return formatDate(v);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
  return String(v);
}

const WEEKDAY_BEFORE = /\b((?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|Mon|Tue|Wed|Thu|Fri|Sat|Sun)(,?\s+)$/i;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekday = (date: string, like: string) => { const d = DAYS[new Date(date + "T00:00:00Z").getUTCDay()]; return like.length <= 3 ? d.slice(0, 3) : d; };

/** A conclusion short enough that only its result can be out of date once the result is replaced. */
const onlyStates = (text: string, result: Scalar) => {
  const at = locate(text, result);
  return at !== null && !/\d/.test(text.slice(0, at[0]) + text.slice(at[1]));
};

/** Replace a stated value in prose, number for number, keeping how each was written. */
export function replaceValue(text: string, from: Scalar, to: Scalar): string {
  if (typeof from === "number" && typeof to === "number") {
    const dates = dateSpans(text);
    const out = text.replace(NUM_TOKEN, (tok, offset: number, whole: string) => {
      if (dates.some(([a, b]) => offset >= a && offset < b)) return tok;
      const prev = whole[offset - 1] ?? "";
      if (/[\w.]/.test(prev) && !/[$₹€£]/.test(prev)) return tok;
      const n = toNumber(tok);
      return n !== null && same(n, from) ? formatLike(to, tok) : tok;
    }).replace(new RegExp(`\\b${NUM_WORD}(?=\\s*\\(|[\\s-]+(?:(?:calendar|business|working|clear)\\s+)?(?:${UNIT_WORDS}|per\\s?cent)s?\\b)`, "gi"), w => (same(wordToNumber(w), from) ? formatLike(to, w) : w));
    return fixPlurals(out, to);
  }
  if (isDate(from) && isDate(to)) {
    let out = "", at = 0;
    for (const t of datesIn(text)) {
      if (t.date !== from) continue;
      // "Saturday 1 May 2027": the weekday moves with the date.
      const before = text.slice(at, t.start).replace(WEEKDAY_BEFORE, (_m, day: string, gap: string) => weekday(to, day) + gap);
      out += before + formatDate(to, t.text);
      at = t.end;
    }
    return out + text.slice(at);
  }
  const esc = String(from).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w])${esc}(?![\\w])`, "gi"), String(to));
}

/** "1 years" → "1 year", "4 year" → "4 years", for the units a value is usually stated in. */
function fixPlurals(text: string, n: number): string {
  if (typeof n !== "number") return text;
  const w = numberToWord(n);
  const num = `(?:${String(n).replace(".", "\\.")}${w ? "|" + w : ""})`;
  return text.replace(new RegExp(`\\b(${num})(\\s+)(${UNIT_WORDS})(s?)\\b`, "gi"), (_m, a, sp, unit) => `${a}${sp}${unit}${n === 1 ? "" : "s"}`);
}

// ── Tracking a value in its source ────────────────────────────────────

const flex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");

/** A contract clause is often one long line. Beyond this it is more likely minified data. */
export const MAX_LINE = 1500;

function linesOf(content: string): string[] {
  return content.split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).filter(l => l.length >= 2 && l.length <= MAX_LINE);
}

/** Where in a line the value sits: [start, end) of the token, or null. */
function locate(line: string, value: Scalar): [number, number] | null {
  if (isDate(value)) {
    const t = datesIn(line).find(x => x.date === value);
    return t ? [t.start, t.end] : null;
  }
  if (typeof value === "number") {
    // A number inside a date is only used when nothing else on the line fits.
    const dates = dateSpans(line);
    let inDate: [number, number] | null = null;
    for (const m of line.matchAll(NUM_TOKEN)) {
      const prev = line[m.index! - 1] ?? "";
      if (/[\w.]/.test(prev) && !/[$₹€£]/.test(prev)) continue;
      const n = toNumber(m[0]);
      if (n === null || !same(n, value)) continue;
      const at: [number, number] = [m.index!, m.index! + m[0].length];
      if (dates.some(([a, b]) => at[0] >= a && at[0] < b)) { inDate ??= at; continue; }
      return at;
    }
    for (const m of line.matchAll(NUM_WORD_RE)) {
      if (same(wordToNumber(m[0]), value)) return [m.index!, m.index! + m[0].length];
    }
    return inDate;
  }
  const i = line.toLowerCase().indexOf(String(value).toLowerCase());
  return i < 0 ? null : [i, i + String(value).length];
}

/** Whether a line states the value, in digits or words, outside any date. */
export function statesValue(line: string, value: Scalar): boolean {
  const at = locate(line, value);
  return at !== null && (isDate(value) || !dateSpans(line).some(([a, b]) => at[0] >= a && at[0] < b));
}

const words = (t: string) => new Set((t.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []));

/**
 * Find the line in `content` that states the entry's value and remember its shape,
 * so the value can be read again later. Returns an error message if it can't.
 */
export function attachValue(entry: Entry, content: string): string | undefined {
  const v = entry.value;
  if (!v) return;
  const lines = linesOf(content);
  const pins = new Set(entry.witness?.pins ?? []);
  const cands = lines.filter(l => locate(l, v.is) !== null);
  if (!cands.length) return `the value ${formatValue(v.is)} for ${v.name} is not in ${entry.witness?.target ?? "the source"}`;
  // Prefer the line that names the value, then a pinned line, then the one closest to what the entry says.
  const nameWords = new Set(v.name.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3));
  const said = words(`${entry.label} ${entry.content}`);
  const score = (l: string) => {
    const ws = words(l);
    let s = 0;
    for (const w of nameWords) if (ws.has(w) || l.toLowerCase().includes(w)) s += 10;
    if (pins.has(l)) s += 5;
    for (const w of ws) if (said.has(w)) s += 1;
    return s;
  };
  const line = [...cands].sort((a, b) => score(b) - score(a))[0];
  v.line = line;
  v.pattern = shapeOf(line, v.is);
  return;
}

const slot = (value: Scalar) => (isDate(value) ? DATE_SRC : typeof value === "number" ? `(?:-?[\\d,]*\\d(?:\\.\\d+)?|${NUM_WORD})` : ".+?");

/**
 * The line with its value cut out, as a pattern with the value as its named group. `others` are
 * values other facts read from the same line: they may change too without hiding this one.
 */
function shapeOf(line: string, value: Scalar, others: Scalar[] = []): string {
  const holes: Array<{ at: [number, number]; src: string }> = [{ at: locate(line, value)!, src: `(?<value>${slot(value)})` }];
  for (const o of others) {
    const at = locate(line, o);
    if (at && holes.every(h => at[1] <= h.at[0] || at[0] >= h.at[1])) holes.push({ at, src: slot(o) });
  }
  holes.sort((a, b) => a.at[0] - b.at[0]);
  let out = "", from = 0;
  for (const h of holes) {
    let before = line.slice(from, h.at[0]);
    const word = h.src.includes(NUM_WORD) ? WORD_BEFORE.exec(before) : null;
    if (word) before = before.slice(0, word.index);
    out += unitFlex(flex(before), from > 0);
    if (word) out += h.src.startsWith("(?<value>") ? `(?<words>${NUM_WORD})\\s*\\(` : `${NUM_WORD}\\s*\\(`;
    out += h.src;
    from = h.at[1];
  }
  return `^${out}${unitFlex(flex(line.slice(from)), true)}$`;
}

/** The unit after a number may turn singular or plural when the number changes. */
const unitFlex = (src: string, afterValue: boolean) =>
  afterValue ? src.replace(new RegExp(`^((?:\\\\\\))?\\\\s\\+(?:${UNIT_WORDS}))s?(?![a-z])`, "i"), "$1s?") : src;

/** Read the value again from its line. Undefined when the line is gone or matches more than once. */
export function readValue(entry: Entry, content: string, others: Scalar[] = []): Scalar | undefined {
  const v = entry.value;
  if (!v?.pattern) return;
  const patterns = [v.pattern];
  if (others.length && v.line && locate(v.line, v.is)) patterns.push(shapeOf(v.line, v.is, others));
  for (const p of patterns) {
    const re = new RegExp(p, "i");
    const found: Array<{ value: Scalar; line: string }> = [];
    for (const l of linesOf(content)) {
      const m = re.exec(l);
      if (!m) continue;
      const raw = m.groups?.value ?? m[1];
      const value = isDate(v.is) ? parseDate(raw) : typeof v.is === "number" ? toNumber(raw) : raw.trim();
      if (value === null || value === "") continue;
      // "sixty (90) days": the words and the figure disagree, so neither can be taken as the value.
      const spelled = m.groups?.words;
      if (spelled && !same(wordToNumber(spelled), value)) continue;
      found.push({ value, line: l });
    }
    const distinct = found.filter((f, k) => found.findIndex(g => same(g.value, f.value)) === k);
    if (distinct.length > 1) return;
    if (!distinct.length) continue;
    v.line = distinct[0].line;
    if (p !== v.pattern) v.pattern = shapeOf(v.line, distinct[0].value);
    return distinct[0].value;
  }
  return;
}

/** Values other facts read (or read, before a revision) from the line this fact's value sits on. */
export function valuesOnLine(bb: Blackboard, entry: Entry): Scalar[] {
  const line = entry.value?.line;
  if (!line) return [];
  const out: Scalar[] = [];
  for (const o of bb.entries) {
    if (o.id === entry.id || !o.value?.pattern) continue;
    if (o.value.line === line) out.push(o.value.is);
    for (const r of o.revisions ?? []) if (r.line_before === line && typeof r.from !== "boolean") out.push(r.from);
  }
  return out;
}

export interface LineMove { from: string; to: string; name: string; was: Scalar; now: Scalar }

/**
 * Lines that read differently in `content` only because a value another fact tracks has changed.
 * A fact resting on such a line has not lost its footing, unless it states the old value itself.
 */
export function linesMoved(bb: Blackboard, entry: Entry, content: string): LineMove[] {
  const lines = new Set(linesOf(content));
  const out: LineMove[] = [];
  for (const o of bb.entries) {
    if (o.id === entry.id || o.rule || !o.value?.pattern || !o.value.line || o.status === "retracted" || o.status === "superseded") continue;
    if (lines.has(o.value.line)) {
      for (const r of o.revisions ?? []) if (r.line_before && typeof r.from !== "boolean") out.push({ from: r.line_before, to: o.value.line, name: o.value.name, was: r.from, now: o.value.is });
      continue;
    }
    const probe = { ...o, value: { ...o.value } } as Entry;
    const now = readValue(probe, content, valuesOnLine(bb, o));
    if (now !== undefined) out.push({ from: o.value.line, to: probe.value!.line!, name: o.value.name, was: o.value.is, now });
  }
  return out;
}

export interface Revision { entry: string; name: string; from: Scalar; to: Scalar }

/**
 * The source changed under a fact. If the fact's value can be read from the same line,
 * revise the fact in place and return what changed; otherwise return undefined.
 */
export function reviseValue(entry: Entry, content: string, detail: string, others: Scalar[] = []): Revision | undefined {
  const v = entry.value;
  if (!v?.pattern) return;
  const before = { line: v.line };
  const to = readValue(entry, content, others);
  if (to === undefined) return;
  const from = v.is;
  if (same(from, to)) return;
  const at = nowIso();
  (entry.revisions ??= []).push({ at, from, to, reason: detail, content_before: entry.content, label_before: entry.label, line_before: before.line, line_after: v.line });
  entry.content = replaceValue(entry.content, from, to);
  entry.label = replaceValue(entry.label, from, to);
  if (entry.witness?.expect) entry.witness.expect = replaceValue(entry.witness.expect, from, to);
  v.is = to;
  return { entry: entry.id, name: v.name, from, to };
}

// ── Rules ─────────────────────────────────────────────────────────────

type Tok = { t: "num" | "str" | "id" | "op"; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)|"([^"]*)"|'([^']*)'|([A-Za-z_][\w]*)|(<=|>=|==|!=|&&|\|\||[-+*/%<>()!?:,]))/y;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) throw new Error(`can't read the rule at "${src.slice(pos, pos + 12)}"`);
    pos = re.lastIndex;
    if (m[1] !== undefined) out.push({ t: "num", v: m[1] });
    else if (m[2] !== undefined || m[3] !== undefined) out.push({ t: "str", v: m[2] ?? m[3] });
    else if (m[4] !== undefined) {
      const w = m[4];
      if (w === "and") out.push({ t: "op", v: "&&" });
      else if (w === "or") out.push({ t: "op", v: "||" });
      else if (w === "not") out.push({ t: "op", v: "!" });
      else out.push({ t: "id", v: w });
    } else out.push({ t: "op", v: m[5] });
  }
  return out;
}

const BIN: Record<string, number> = { "||": 1, "&&": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4, "+": 5, "-": 5, "*": 6, "/": 6, "%": 6 };
const FNS: Record<string, (...a: number[]) => number> = { min: Math.min, max: Math.max, abs: Math.abs, round: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d, floor: Math.floor, ceil: Math.ceil };

/** Names a rule reads. */
export function namesIn(expr: string): string[] {
  const out = new Set<string>();
  const toks = lex(expr);
  toks.forEach((k, i) => {
    if (k.t === "id" && !(toks[i + 1]?.v === "(") && k.v !== "true" && k.v !== "false") out.add(k.v);
  });
  return [...out];
}

/** Evaluate a rule: arithmetic, comparisons, and/or/not, a ? b : c, min/max/abs/round/floor/ceil.
 *  Dates: date - days, date + days, date - date (in days), comparisons, add_months, add_years. */
export function evaluate(expr: string, env: Record<string, Scalar | boolean>): Scalar | boolean {
  const toks = lex(expr);
  let i = 0;
  const peek = () => toks[i];
  const take = (v?: string) => {
    const k = toks[i];
    if (!k || (v !== undefined && k.v !== v)) throw new Error(`expected ${v ?? "more"} in "${expr}"`);
    i++;
    return k;
  };
  const num = (x: unknown) => {
    if (typeof x === "number") return x;
    if (typeof x === "boolean") return x ? 1 : 0;
    const n = toNumber(String(x));
    if (n === null) throw new Error(`"${x}" is not a number`);
    return n;
  };
  /** Dates compare with dates; anything else compares as numbers. */
  const less = (a: Scalar | boolean, b: Scalar | boolean) => {
    if (isDate(a) && isDate(b)) return a < b;
    if (isDate(a) || isDate(b)) throw new Error(`"${expr}" compares a date with something that is not a date`);
    return num(a) < num(b);
  };
  const plus = (a: Scalar | boolean, b: Scalar | boolean, sign: 1 | -1): Scalar => {
    if (isDate(a) && isDate(b)) {
      if (sign === -1) return daysBetween(b, a);
      throw new Error("two dates can't be added");
    }
    if (isDate(a)) return addDays(a, sign * num(b));
    if (isDate(b)) {
      if (sign === 1) return addDays(b, num(a));
      throw new Error("a date can't be taken from a number");
    }
    if (sign === 1 && (typeof a === "string" || typeof b === "string")) return `${a}${b}`;
    return num(a) + sign * num(b);
  };
  const dateFn = (name: string, args: Array<Scalar | boolean>): Scalar | undefined => {
    if (name === "add_months" || name === "add_years") {
      if (args.length !== 2 || !isDate(args[0])) throw new Error(`${name} needs a date and a number`);
      return addMonths(args[0], num(args[1]) * (name === "add_years" ? 12 : 1));
    }
    if ((name === "min" || name === "max") && args.length && args.every(isDate)) {
      const sorted = [...(args as string[])].sort();
      return name === "min" ? sorted[0] : sorted[sorted.length - 1];
    }
    return;
  };
  const primary = (): Scalar | boolean => {
    const k = take();
    if (k.t === "num") return Number(k.v);
    if (k.t === "str") return parseDate(k.v) ?? k.v;
    if (k.t === "op" && k.v === "(") { const v = ternary(); take(")"); return v; }
    if (k.t === "op" && k.v === "-") return -num(primary());
    if (k.t === "op" && k.v === "!") return !primary();
    if (k.t === "id") {
      if (k.v === "true") return true;
      if (k.v === "false") return false;
      if (peek()?.v === "(") {
        const fn = FNS[k.v];
        if (!fn && k.v !== "add_months" && k.v !== "add_years") throw new Error(`unknown function ${k.v}`);
        take("(");
        const args: Array<Scalar | boolean> = [];
        if (peek()?.v !== ")") { args.push(ternary()); while (peek()?.v === ",") { take(","); args.push(ternary()); } }
        take(")");
        return dateFn(k.v, args) ?? fn(...args.map(num));
      }
      if (!(k.v in env)) throw new Error(`no value named ${k.v} on the board`);
      return env[k.v];
    }
    throw new Error(`unexpected "${k.v}" in "${expr}"`);
  };
  const binary = (minPrec: number): Scalar | boolean => {
    let left = primary();
    for (;;) {
      const k = peek();
      const prec = k && k.t === "op" ? BIN[k.v] : undefined;
      if (prec === undefined || prec < minPrec) return left;
      i++;
      const right = binary(prec + 1);
      switch (k.v) {
        case "||": left = Boolean(left) || Boolean(right); break;
        case "&&": left = Boolean(left) && Boolean(right); break;
        case "==": left = same(left, right); break;
        case "!=": left = !same(left, right); break;
        case "<": left = less(left, right); break;
        case "<=": left = !less(right, left); break;
        case ">": left = less(right, left); break;
        case ">=": left = !less(left, right); break;
        case "+": left = plus(left, right, 1); break;
        case "-": left = plus(left, right, -1); break;
        case "*": left = num(left) * num(right); break;
        case "/": left = num(left) / num(right); break;
        case "%": left = num(left) % num(right); break;
      }
    }
  };
  const ternary = (): Scalar | boolean => {
    const c = binary(1);
    if (peek()?.v !== "?") return c;
    take("?");
    const a = ternary();
    take(":");
    const b = ternary();
    return c ? a : b;
  };
  const v = ternary();
  if (i < toks.length) throw new Error(`unexpected "${toks[i].v}" in "${expr}"`);
  if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`"${expr}" does not give a number`);
  return v;
}

/** The named values on the board, and which entry states each. */
export function boardValues(bb: Blackboard): { env: Record<string, Scalar | boolean>; owner: Map<string, string> } {
  const env: Record<string, Scalar | boolean> = {};
  const owner = new Map<string, string>();
  for (const e of bb.entries) {
    if (!e.value || e.status === "retracted" || e.status === "superseded") continue;
    env[e.value.name] = e.value.is;
    owner.set(e.value.name, e.id);
  }
  return { env, owner };
}

/** What a rule's outcome says, in words, if the entry stated its outcomes. */
export function sayOutcome(rule: Rule, result: Scalar | boolean): string | undefined {
  const says = rule.says;
  if (!says) return;
  if (typeof says === "string" && isDate(result)) return says.replace(/\{(result|value)\}/g, formatDate(result, rule.date_like));
  if (typeof says === "string") return says.replace(/\{(result|value)\}/g, typeof result === "number" ? result.toLocaleString("en-IN", { maximumFractionDigits: 2 }) : String(result));
  const key = String(result);
  return says[key as "true" | "false"];
}

/** Run a rule for the first time, when the entry is added. Returns an error message if it can't run. */
export function startRule(bb: Blackboard, entry: Entry): string | undefined {
  const rule = entry.rule;
  if (!rule) return;
  try {
    const { env, owner } = boardValues(bb);
    const names = namesIn(rule.expr);
    // A fixed input that repeats a value already on the board (same name, same value) is linked to
    // that value instead, so the rule re-runs when the value's source changes.
    if (rule.given) {
      for (const n of Object.keys(rule.given)) {
        if (names.includes(n) && owner.has(n) && owner.get(n) !== entry.id && same(env[n], rule.given[n])) delete rule.given[n];
      }
      if (!Object.keys(rule.given).length) delete rule.given;
    }
    // Dates given by the question can be written any way; keep the first one's style for the answer.
    for (const [n, g] of Object.entries(rule.given ?? {})) {
      const d = typeof g === "string" ? parseDate(g) : null;
      if (d) { rule.date_like ??= g as string; rule.given![n] = d; }
    }
    const local = { ...env, ...(rule.given ?? {}) };
    const result = evaluate(rule.expr, local);
    rule.is = result;
    if (isDate(result)) {
      for (const n of names) {
        const o = bb.entries.find(x => x.id === owner.get(n));
        const written = o && isDate(o.value?.is) ? datesIn(`${o.content} ${o.label}`).find(t => t.date === o.value!.is) : undefined;
        if (written) { rule.date_like = written.text; break; }
      }
    }
    const premises = names.filter(n => !(n in (rule.given ?? {}))).map(n => owner.get(n)).filter((x): x is string => !!x && x !== entry.id);
    if (premises.length) entry.derived_from = [...new Set([...(entry.derived_from ?? []), ...premises])];
    if (entry.value) entry.value.is = result as Scalar;
    const said = sayOutcome(rule, result);
    if (said && !entry.content.trim()) entry.content = said;
    return;
  } catch (e) {
    delete entry.rule;
    return (e as Error).message;
  }
}

export interface Recompute {
  /** Conclusions whose rule gave a different result, now rewritten */
  changed: Array<{ entry: string; from: Scalar | boolean; to: Scalar | boolean }>;
  /** Conclusions whose rule ran again and gave the same result: they still hold */
  held: string[];
}

/**
 * Values changed: run every rule that uses them, in dependency order.
 * `dependentsOf` gives the entries resting on an entry.
 */
export function recompute(bb: Blackboard, changedIds: string[], dependentsOf: (id: string) => string[], reason: string): Recompute {
  const byId = new Map(bb.entries.map(e => [e.id, e]));
  const out: Recompute = { changed: [], held: [] };
  const queue = [...changedIds];
  const seen = new Set<string>();
  let guard = 0;
  while (queue.length && guard++ < 500) {
    const id = queue.shift()!;
    for (const did of dependentsOf(id)) {
      const d = byId.get(did);
      if (!d?.rule || d.status === "retracted" || d.status === "superseded") continue;
      const { env } = boardValues(bb);
      // The wording may quote the input too: "1 April 2027, being 90 days before the Term ends".
      const saidWas = d.rule.is !== undefined ? sayOutcome(d.rule, d.rule.is) : undefined;
      const input = byId.get(id)?.revisions?.at(-1);
      if (typeof d.rule.says === "string" && input && typeof input.from !== "boolean" && typeof input.to !== "boolean") {
        d.rule.says = replaceValue(d.rule.says, input.from, input.to);
      }
      let result: Scalar | boolean;
      try { result = evaluate(d.rule.expr, { ...env, ...(d.rule.given ?? {}) }); } catch { continue; }
      if (d.rule.is !== undefined && same(d.rule.is, result)) {
        if (!seen.has(did) && !out.changed.some(c => c.entry === did)) out.held.push(did);
        seen.add(did);
        continue;
      }
      const from = d.rule.is as Scalar | boolean;
      const at = nowIso();
      (d.revisions ??= []).push({ at, from, to: result, reason, content_before: d.content, label_before: d.label });
      d.rule.is = result;
      const said = sayOutcome(d.rule, result);
      if (said) {
        if (saidWas && d.label === saidWas) d.label = said;
        else if (typeof from !== "boolean" && typeof result !== "boolean") d.label = replaceValue(d.label, from, result);
        d.content = said;
      } else {
        // No outcome text to rewrite from. A bare statement of the result can be updated; the working or
        // caveats around it may quote old figures, so then the new result goes first and the prose is kept as history.
        const sameKind = (typeof from === "number" && typeof result === "number") || (isDate(from) && isDate(result));
        const write = (v: Scalar | boolean) => (isDate(v) ? formatDate(v, d.rule!.date_like) : formatValue(v as Scalar));
        d.content = sameKind && onlyStates(d.content, from as Scalar)
          ? replaceValue(d.content, from as Scalar, result as Scalar)
          : `Now ${write(result)}, was ${write(from)} (${reason}). As first written: ${d.content.replace(/^Now .*? As first written: /s, "")}`;
        if (sameKind) d.label = replaceValue(d.label, from as Scalar, result as Scalar);
      }
      if (d.value) d.value.is = result as Scalar;
      out.held = out.held.filter(x => x !== did);
      out.changed.push({ entry: did, from, to: result });
      seen.add(did);
      queue.push(did);
    }
  }
  return out;
}
