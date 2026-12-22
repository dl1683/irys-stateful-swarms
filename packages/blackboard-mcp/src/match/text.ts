// Turns messy policy text into comparable tokens while keeping a pointer back to
// the original characters, so every verdict can show the exact source clause.

export interface Token {
  /** Normalised form: "co", "payment", "30", "pct", "500000", "rs" */
  t: string;
  /** Character range in the original text */
  s: number;
  e: number;
}

export interface Segment {
  from: number; // token index, inclusive
  to: number; // token index, exclusive
}

export interface ParsedDoc {
  text: string;
  tokens: Token[];
  segments: Segment[];
}

const WORD_NUMBERS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  twelve: "12", fifteen: "15", twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60", ninety: "90",
};

const ALIASES: Record<string, string> = {
  "%": "pct", percent: "pct", percentage: "pct", "₹": "rs", inr: "rs", rupees: "rs",
  usd: "$", dollar: "$", dollars: "$", eur: "€", euro: "€", euros: "€", gbp: "£", annum: "annual", annually: "annual", yearly: "annual",
  yrs: "year", yr: "year", years: "year", months: "month", weeks: "week", days: "day", hrs: "hour", hr: "hour", hours: "hour",
  lakhs: "lakh", lac: "lakh", lacs: "lakh", crores: "crore", nil: "no", copay: "copayment", copayments: "copayment",
};

const SCALES: Record<string, number> = { thousand: 1e3, lakh: 1e5, million: 1e6, mn: 1e6, crore: 1e7, billion: 1e9, bn: 1e9, trillion: 1e12 };
/** Only read as a scale when stuck to a currency amount, as in "$50M" */
const SHORT_SCALES: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

export const isCurrency = (t: string | undefined): boolean => t === "rs" || t === "$" || t === "€" || t === "£";

function normaliseWord(w: string): string {
  const alias = ALIASES[w] ?? WORD_NUMBERS[w];
  if (alias) return alias;
  // British and American spellings are mixed freely between revisions.
  return w.replace(/is(ation|ations|ed|e|ing)$/, "iz$1").replace(/([a-z]{4,}[^s])s$/, "$1");
}

/** Lines repeated on most pages (headers, footers) sit in the middle of clauses once a PDF is flattened. */
function boilerplateRanges(text: string): Array<[number, number]> {
  const pages = text.split("\f");
  if (pages.length < 4) return [];
  const key = (l: string) => l.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  const seen = new Map<string, number>();
  for (const p of pages) for (const k of new Set(p.split("\n").map(key))) if (k) seen.set(k, (seen.get(k) ?? 0) + 1);
  const ranges: Array<[number, number]> = [];
  let pos = 0;
  for (const p of pages) {
    let lp = pos;
    for (const l of p.split("\n")) {
      const k = key(l);
      // Bare "#" lines are often table cells, so only strip repeated text.
      if (/[a-z]{3}/i.test(k) && k.length > 15 && (seen.get(k) ?? 0) >= pages.length * 0.6) ranges.push([lp, lp + l.length]);
      lp += l.length + 1;
    }
    pos += p.length + 1;
  }
  return ranges;
}

// A word broken over a line ("hospitali-\nsation") is read as one word.
const TOKEN_RE = /\d[\d,]*(?:\.\d+)?|\p{L}+(?:-[ \t]*\n\s*\p{Ll}+)*|[%₹$€£]/gu;

export function tokenize(text: string): Token[] {
  const skip = boilerplateRanges(text);
  let si = 0;
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const s = m.index;
    while (si < skip.length && skip[si]![1] <= s) si++;
    if (si < skip.length && s >= skip[si]![0]) continue;
    const raw = m[0].toLowerCase().replace(/-\s+/g, "");
    let e = s + m[0].length;
    if (/^\d/.test(raw)) {
      // "3. " or "(2) " opening a line is a list marker, not an amount.
      if (raw.length <= 2 && /(?:^|[\n\f])\s*\(?$/.test(text.slice(Math.max(0, s - 6), s)) && /^[.)]\s/.test(text.slice(e, e + 2))) continue;
      const trimmed = raw.replace(/,+$/, "");
      e -= raw.length - trimmed.length;
      out.push({ t: String(Number(trimmed.replace(/,/g, ""))), s, e });
      continue;
    }
    // "No. 129" is a number label, not a negation.
    const t = raw === "no" && /^\s*\.?\s*:?\s*\d/.test(text.slice(e, e + 6)) ? "number" : normaliseWord(raw);
    const prev = out.at(-1);
    // "5 lakh" -> 500000, "$1.2 billion" -> 1200000000
    const scale = SCALES[t] ?? (prev?.e === s && isCurrency(out.at(-2)?.t) ? SHORT_SCALES[t] : undefined);
    if (scale && prev && /^\d/.test(prev.t)) {
      prev.t = String(Math.round(Number(prev.t) * scale));
      prev.e = e;
      continue;
    }
    // "co-payment", "co payment", "co-\npayment" -> one token
    if (prev?.t === "co" && (t === "payment" || t === "pay") && s - prev.e <= 3) {
      prev.t = "copayment";
      prev.e = e;
      continue;
    }
    if (prev?.t === "per" && t === "cent") {
      prev.t = "pct";
      prev.e = e;
      continue;
    }
    out.push({ t, s, e });
  }
  return out;
}

// A clause starts at a list marker ("A.", "iii)", "3.") at a line start, or after a sentence end.
const MARKER = /(?:^|\n|\f)\s*(?:[●•▪-]\s*|(?:\(?(?:[ivx]{1,5}|[a-z]|\d{1,2}(?:\.\d{1,2})*)[.)])\s*)(?=\S)/gi;
const SENTENCE_END = /(?<!\b(?:Rs|No|Dr|viz|etc|e\.g|i\.e))[.;](?=\s+[A-Z(])/g;
const BLANK = /\n\s*\n/g;
/** A Markdown heading is a clause of its own, even with no blank line around it. */
const HEADING = /^#{1,6}[ \t].*(?:\n|$)/gm;

/** Rows of rupee figures, such as "5,00,000 21,500 2,75,000". */
export function isTableText(line: string): boolean {
  const amounts = line.match(/\d[\d,]{3,}/g)?.length ?? 0;
  const words = line.match(/\p{L}{3,}/gu)?.length ?? 0;
  return amounts >= 2 && amounts * 3 >= words;
}

export function parseDoc(text: string): ParsedDoc {
  const tokens = tokenize(text);
  const cuts = new Set<number>();
  for (const re of [MARKER, SENTENCE_END, BLANK]) for (const m of text.matchAll(re)) cuts.add(m.index + (re === MARKER ? 0 : m[0].length));
  for (const m of text.matchAll(HEADING)) cuts.add(m.index).add(m.index + m[0].length);
  // Keep flattened tables apart from the sentences they run into.
  let pos = 0;
  let wasTable = false;
  for (const line of text.split("\n")) {
    if (line.trim()) {
      const table = isTableText(line);
      if (table !== wasTable) cuts.add(pos);
      wasTable = table;
    }
    pos += line.length + 1;
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const segments: Segment[] = [];
  let from = 0;
  let c = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const s = tokens[i]?.s ?? Infinity;
    let cut = i === tokens.length;
    while (c < sorted.length && sorted[c]! <= s) { cut = true; c++; }
    if (cut && i > from) { segments.push({ from, to: i }); from = i; }
  }
  return { text, tokens, segments };
}

export function sliceText(doc: ParsedDoc, seg: Segment): string {
  const a = doc.tokens[seg.from];
  const b = doc.tokens[seg.to - 1];
  if (!a || !b) return "";
  let out = "";
  let last = a.s;
  // Leave out page headers: they are the only long stretches with no tokens.
  for (let i = seg.from; i < seg.to; i++) {
    const tk = doc.tokens[i]!;
    const gap = doc.text.slice(last, tk.s);
    out += /[\p{L}]{3}/u.test(gap) ? " " : gap;
    out += doc.text.slice(tk.s, tk.e);
    last = tk.e;
  }
  const tail = /^(?:\/-|[.)])+/.exec(doc.text.slice(last, last + 3))?.[0] ?? "";
  return (out + tail).replace(/(\p{L})-\s*\n\s*(\p{Ll})/gu, "$1-$2").replace(/\s+/g, " ").trim();
}

/** 1-based page number, when the text keeps form feeds between pages. */
export function pageOf(doc: ParsedDoc, seg: Segment): number | null {
  if (!doc.text.includes("\f")) return null;
  return doc.text.slice(0, doc.tokens[seg.from]?.s ?? 0).split("\f").length;
}
