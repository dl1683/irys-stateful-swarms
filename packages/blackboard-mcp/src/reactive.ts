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


const nowIso = () => new Date().toISOString();

// ── Numbers ───────────────────────────────────────────────────────────

const NUM_TOKEN = /-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g;

// Statutes and contracts write small numbers as words: "five years", "forty-eight hours".
const UNITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const NUM_WORD = `(?:(?:${TENS.slice(2).join("|")})(?:[- ](?:${UNITS.slice(1, 10).join("|")}))?|${UNITS.join("|")})`;
const UNIT_WORDS = "year|month|week|day|hour|minute|employee|worker|time|instalment|installment";
const NUM_WORD_RE = new RegExp(`\\b${NUM_WORD}\\b`, "gi");

function wordToNumber(w: string): number | null {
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

function numberToWord(n: number): string | null {
  if (!Number.isInteger(n) || n < 0 || n > 99) return null;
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
    const w = numberToWord(n);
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

export function formatValue(v: Scalar): string {
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
  return String(v);
}

/** Replace a stated value in prose, number for number, keeping how each was written. */
export function replaceValue(text: string, from: Scalar, to: Scalar): string {
  if (typeof from === "number" && typeof to === "number") {
    const out = text.replace(NUM_TOKEN, (tok, offset: number, whole: string) => {
      const prev = whole[offset - 1] ?? "";
      if (/[\w.]/.test(prev) && !/[$₹€£]/.test(prev)) return tok;
      const n = toNumber(tok);
      return n !== null && same(n, from) ? formatLike(to, tok) : tok;
    }).replace(new RegExp(`\\b${NUM_WORD}(?=[\\s-]+(?:${UNIT_WORDS}|per\\s?cent)s?\\b)`, "gi"), w => (same(wordToNumber(w), from) ? formatLike(to, w) : w));
    return fixPlurals(out, to);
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

function linesOf(content: string): string[] {
  return content.split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).filter(l => l.length >= 2 && l.length <= 400);
}

/** Where in a line the value sits: [start, end) of the token, or null. */
function locate(line: string, value: Scalar): [number, number] | null {
  if (typeof value === "number") {
    for (const m of line.matchAll(NUM_TOKEN)) {
      const prev = line[m.index! - 1] ?? "";
      if (/[\w.]/.test(prev) && !/[$₹€£]/.test(prev)) continue;
      const n = toNumber(m[0]);
      if (n !== null && same(n, value)) return [m.index!, m.index! + m[0].length];
    }
    for (const m of line.matchAll(NUM_WORD_RE)) {
      if (same(wordToNumber(m[0]), value)) return [m.index!, m.index! + m[0].length];
    }
    return null;
  }
  const i = line.toLowerCase().indexOf(String(value).toLowerCase());
  return i < 0 ? null : [i, i + String(value).length];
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
  const [i, j] = locate(line, v.is)!;
  const valueRe = typeof v.is === "number" ? `(-?[\\d,]*\\d(?:\\.\\d+)?|${NUM_WORD})` : "(.+?)";
  // The unit after a number may turn singular or plural when the number changes.
  const after = flex(line.slice(j)).replace(new RegExp(`^(\\\\s\\+(?:${UNIT_WORDS}))s?(?![a-z])`, "i"), "$1s?");
  v.line = line;
  v.pattern = `^${flex(line.slice(0, i))}${valueRe}${after}$`;
  return;
}

/** Read the value again from its line. Undefined when the line is gone or matches more than once. */
export function readValue(entry: Entry, content: string): Scalar | undefined {
  const v = entry.value;
  if (!v?.pattern) return;
  const re = new RegExp(v.pattern, "i");
  const found: Array<{ value: Scalar; line: string }> = [];
  for (const l of linesOf(content)) {
    const m = re.exec(l);
    if (!m) continue;
    const raw = m[1];
    const value = typeof v.is === "number" ? toNumber(raw) : raw.trim();
    if (value === null || value === "") continue;
    found.push({ value, line: l });
  }
  const distinct = found.filter((f, k) => found.findIndex(g => same(g.value, f.value)) === k);
  if (distinct.length !== 1) return;
  v.line = distinct[0].line;
  return distinct[0].value;
}

export interface Revision { entry: string; name: string; from: Scalar; to: Scalar }

/**
 * The source changed under a fact. If the fact's value can be read from the same line,
 * revise the fact in place and return what changed; otherwise return undefined.
 */
export function reviseValue(entry: Entry, content: string, detail: string): Revision | undefined {
  const v = entry.value;
  if (!v?.pattern) return;
  const before = { line: v.line };
  const to = readValue(entry, content);
  if (to === undefined) { v.line = before.line; return; }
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

/** Evaluate a rule: arithmetic, comparisons, and/or/not, a ? b : c, min/max/abs/round/floor/ceil. */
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
  const primary = (): Scalar | boolean => {
    const k = take();
    if (k.t === "num") return Number(k.v);
    if (k.t === "str") return k.v;
    if (k.t === "op" && k.v === "(") { const v = ternary(); take(")"); return v; }
    if (k.t === "op" && k.v === "-") return -num(primary());
    if (k.t === "op" && k.v === "!") return !primary();
    if (k.t === "id") {
      if (k.v === "true") return true;
      if (k.v === "false") return false;
      if (peek()?.v === "(") {
        const fn = FNS[k.v];
        if (!fn) throw new Error(`unknown function ${k.v}`);
        take("(");
        const args: number[] = [];
        if (peek()?.v !== ")") { args.push(num(ternary())); while (peek()?.v === ",") { take(","); args.push(num(ternary())); } }
        take(")");
        return fn(...args);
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
        case "<": left = num(left) < num(right); break;
        case "<=": left = num(left) <= num(right); break;
        case ">": left = num(left) > num(right); break;
        case ">=": left = num(left) >= num(right); break;
        case "+": left = typeof left === "string" || typeof right === "string" ? `${left}${right}` : num(left) + num(right); break;
        case "-": left = num(left) - num(right); break;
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
    const local = { ...env, ...(rule.given ?? {}) };
    const result = evaluate(rule.expr, local);
    rule.is = result;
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
        const saidBefore = sayOutcome(d.rule, from);
        if (saidBefore && d.label === saidBefore) d.label = said;
        d.content = said;
      } else {
        d.content = typeof from === "number" && typeof result === "number"
          ? replaceValue(d.content, from, result)
          : `${d.content} [Recomputed: now ${formatValue(result as Scalar)}, was ${formatValue(from as Scalar)}.]`;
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
