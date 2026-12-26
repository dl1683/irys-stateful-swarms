import type { Blackboard, Document, Entry } from "./types.js";

/**
 * Checks that the quote an entry cites really appears in the registered document.
 *
 * Results are computed from the stored text on demand and never persisted, so
 * boards written by older versions are checked too, and a result can't go stale
 * when a document is registered after the entry that cites it.
 */
export type EvidenceStatus =
  | "verified"          // quote is in the document (ignoring case, spacing, typography)
  | "close"             // near match: wording differs, but no number, negation or modal does
  | "not_found"         // quote is not in the document
  | "unknown_document"  // cited document was never registered on this board
  | "locator"           // a pointer such as "p. 12", not a quote, so it can't be checked
  | "no_quote";         // document cited without any quote

export interface EvidenceCheck {
  status: EvidenceStatus;
  document?: string;
  /** Closest passage in the document, when the quote is not an exact match. */
  nearest?: string;
}

const CLOSE_THRESHOLD = 0.85;
const NEAREST_THRESHOLD = 0.5;
/** Upper bound on fuzzy-alignment work (quote words x document words). */
const MAX_ALIGN_CELLS = 40_000_000;

/** Words that flip or change the meaning of a sentence: these must match for a "close" result. */
const MEANING_WORDS = new Set([
  "no", "not", "never", "none", "nor", "neither", "without", "cannot", "except", "unless", "only",
  "shall", "must", "may", "might", "will", "would", "can", "could", "should",
]);

const LOCATOR = /^(?:(?:pp?|pages?|lines?|ll?|sections?|sec|§+|clauses?|cl|articles?|art|paras?|paragraphs?|tables?|figures?|fig|rows?|chapters?|ch|slides?|sheets?)\.?\s*#?[\divxlc]+(?:[.\-:–][\da-z]+)*(?:\([\da-z]+\))*[\s,;&]*)+$/i;

export function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Normalized text per document. Weak, so it is dropped with the board it came from. */
const cache = new WeakMap<Document, string>();
function docText(doc: Document): string {
  let t = cache.get(doc);
  if (t === undefined) cache.set(doc, (t = normalize(doc.text)));
  return t;
}

const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{M}\p{N}]/u.test(c);
const isDigit = (c: string | undefined) => c !== undefined && /\p{N}/u.test(c);

/** Index of `quote` in `text` as whole words/numbers: "30 days" must not match "130 days". */
function findWhole(text: string, quote: string, from = 0): number {
  for (let i = text.indexOf(quote, from); i >= 0; i = text.indexOf(quote, i + 1)) {
    const end = i + quote.length;
    const first = quote[0], last = quote[quote.length - 1];
    const cutsStart = (isWord(first) && isWord(text[i - 1]))
      || (isDigit(first) && /[.,]/.test(text[i - 1] ?? "") && isDigit(text[i - 2]));
    const cutsEnd = (isWord(last) && isWord(text[end]))
      || (isDigit(last) && /[.,]/.test(text[end] ?? "") && isDigit(text[end + 1]));
    if (!cutsStart && !cutsEnd) return i;
  }
  return -1;
}

const words = (s: string): string[] => s.match(/[\p{L}\p{M}\p{N}]+(?:['.,\-/][\p{L}\p{M}\p{N}]+)*[%]?/gu) ?? [];

/** Document words, plus each distinct word as an integer so comparisons are cheap. */
interface Tokens { list: string[]; ids: Uint32Array; vocab: Map<string, number> }
const tokenCache = new WeakMap<Document, Tokens>();
function docTokens(doc: Document): Tokens {
  let t = tokenCache.get(doc);
  if (!t) {
    const list = words(docText(doc));
    const vocab = new Map<string, number>();
    const ids = Uint32Array.from(list, w => {
      let id = vocab.get(w);
      if (id === undefined) vocab.set(w, (id = vocab.size + 1));
      return id;
    });
    tokenCache.set(doc, (t = { list, ids, vocab }));
  }
  return t;
}

/** Best word-level alignment of `q` anywhere inside `d` (Sellers' algorithm). */
function align(q: Uint32Array, d: Uint32Array): { similarity: number; start: number; end: number } {
  let prev = new Uint32Array(d.length + 1);
  let prevStart = new Uint32Array(d.length + 1).map((_, j) => j);
  let cur = new Uint32Array(d.length + 1);
  let curStart = new Uint32Array(d.length + 1);
  for (let i = 1; i <= q.length; i++) {
    cur[0] = i;
    curStart[0] = 0;
    const word = q[i - 1];
    let left = i, leftStart = 0;
    for (let j = 1; j <= d.length; j++) {
      let cost = prev[j - 1] + (word === d[j - 1] ? 0 : 1);
      let start = prevStart[j - 1];
      // On equal cost take the longer passage, so a dropped "not" stays inside it.
      const del = prev[j] + 1, ins = left + 1;
      if (del < cost || (del === cost && prevStart[j] < start)) { cost = del; start = prevStart[j]; }
      if (ins < cost || (ins === cost && leftStart < start)) { cost = ins; start = leftStart; }
      cur[j] = left = cost;
      curStart[j] = leftStart = start;
    }
    [prev, cur] = [cur, prev];
    [prevStart, curStart] = [curStart, prevStart];
  }
  let end = 0;
  for (let j = 1; j <= d.length; j++) {
    if (prev[j] < prev[end] || (prev[j] === prev[end] && j - prevStart[j] > end - prevStart[end])) end = j;
  }
  return { similarity: 1 - prev[end] / q.length, start: prevStart[end], end };
}

/** Numbers, negations and modals, in order. */
const meaning = (ws: string[]): string =>
  ws.filter(w => /\p{N}/u.test(w) || MEANING_WORDS.has(w) || w.endsWith("n't")).join(" ");

const results = new WeakMap<Document, Map<string, EvidenceCheck>>();

export function checkQuote(doc: Document, rawQuote: string): EvidenceCheck {
  let seen = results.get(doc);
  if (!seen) results.set(doc, (seen = new Map()));
  let check = seen.get(rawQuote);
  if (!check) seen.set(rawQuote, (check = compareQuote(doc, rawQuote)));
  return check;
}

function compareQuote(doc: Document, rawQuote: string): EvidenceCheck {
  const text = docText(doc);
  const quote = normalize(rawQuote).replace(/^["']+|["']+$/g, "").trim();
  // Punctuation alone proves nothing.
  if (!isWord(quote.match(/[\p{L}\p{N}]/u)?.[0])) return { status: "no_quote", document: doc.id };
  if (findWhole(text, quote) >= 0) return { status: "verified", document: doc.id };
  // Checked after the exact match, so a literal "Section 4" in the text still verifies.
  if (LOCATOR.test(quote)) return { status: "locator", document: doc.id };

  // Shortened quote ("A ... B"): every part must be present, in order. Reported as
  // "close" because the words left out can change the meaning.
  const parts = quote.split(/\s*(?:\[\s*)?\.{3,}(?:\s*\])?\s*/).filter(p => words(p).length > 0);
  if (parts.length > 1) {
    let pos = 0, first = -1;
    const inOrder = parts.every(p => {
      const i = findWhole(text, p, pos);
      if (i < 0) return false;
      if (first < 0) first = i;
      pos = i + p.length;
      return true;
    });
    if (inOrder) return { status: "close", document: doc.id, nearest: clip(text.slice(first, pos)) };
  }

  const q = words(quote), d = docTokens(doc);
  if (d.list.length === 0 || q.length * d.list.length > MAX_ALIGN_CELLS) return { status: "not_found", document: doc.id };
  const best = align(Uint32Array.from(q, w => d.vocab.get(w) ?? 0), d.ids);
  const passage = d.list.slice(best.start, best.end);
  const nearest = best.similarity >= NEAREST_THRESHOLD ? clip(passage.join(" ")) : undefined;
  const close = best.similarity >= CLOSE_THRESHOLD && meaning(q) === meaning(passage);
  return { status: close ? "close" : "not_found", document: doc.id, ...(nearest ? { nearest } : {}) };
}

function clip(s: string, max = 300): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** Documents matching a citation, by ID or, failing that, by name. */
export function resolveDocuments(bb: Blackboard, ref: string): Document[] {
  const byId = bb.documents.filter(d => d.id === ref);
  return byId.length ? byId : bb.documents.filter(d => d.name === ref);
}

const RANK: EvidenceStatus[] = ["verified", "close", "locator", "no_quote", "not_found", "unknown_document"];

/** Returns null for entries that cite no source: they make no claim to check. */
export function checkEntry(bb: Blackboard, e: Entry): EvidenceCheck | null {
  if (!e.source || (!e.source.document && !e.source.evidence)) return null;
  const docs = resolveDocuments(bb, e.source.document);
  if (docs.length === 0) return { status: "unknown_document" };
  // Two documents can share a name; take the best result.
  return docs
    .map(d => checkQuote(d, e.source!.evidence))
    .sort((a, b) => RANK.indexOf(a.status) - RANK.indexOf(b.status))[0];
}

export const isFailed = (c: EvidenceCheck | null): boolean =>
  c?.status === "not_found" || c?.status === "unknown_document";

/** BLACKBOARD_EVIDENCE=warn reports failed quotes without blocking convergence. */
export const evidenceBlocks = (): boolean => process.env.BLACKBOARD_EVIDENCE !== "warn";

export interface EvidenceFinding { entry: Entry; check: EvidenceCheck }

/** Active entries whose evidence failed, and those that deserve a second look. */
export function auditEvidence(bb: Blackboard): { failed: EvidenceFinding[]; warnings: EvidenceFinding[] } {
  const failed: EvidenceFinding[] = [], warnings: EvidenceFinding[] = [];
  for (const entry of bb.entries) {
    if (entry.status !== "active") continue;
    const check = checkEntry(bb, entry);
    if (!check || check.status === "verified") continue;
    (isFailed(check) ? failed : warnings).push({ entry, check });
  }
  return { failed, warnings };
}

export function describeCheck(c: EvidenceCheck): string {
  switch (c.status) {
    case "verified": return "✓ quote found in document";
    case "close": return "⚠ close match, wording differs";
    case "not_found": return "✕ quote NOT found in document";
    case "unknown_document": return "✕ cited document is not registered";
    case "locator": return "⚠ location only, no quote to check";
    case "no_quote": return "⚠ no quote given";
  }
}

/** Source text behind an entry, or null unless its exact quote was found. */
function backing(bb: Blackboard, e: Entry): string | null {
  const c = checkEntry(bb, e);
  if (c?.status !== "verified") return null;
  const doc = bb.documents.find(d => d.id === c.document);
  return doc ? docText(doc) : null;
}

/**
 * True when `supporter` brings a source that `target` doesn't already rest on.
 * Sources are compared by text, so registering one document twice doesn't count twice.
 */
export function addsIndependentSource(bb: Blackboard, target: Entry, supporter: Entry): boolean {
  if (supporter.id === target.id) return false;
  const source = backing(bb, supporter);
  if (source === null || source === backing(bb, target)) return false;
  return !bb.entries.some(e =>
    e.id !== supporter.id && e.supports_entries.includes(target.id) && backing(bb, e) === source);
}
