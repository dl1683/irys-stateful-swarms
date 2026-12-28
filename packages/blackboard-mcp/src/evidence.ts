import type { Blackboard, Document, Entry } from "./types.js";

/**
 * Checks that the quote an entry cites really appears in the registered document.
 *
 * Results are computed from the stored text on demand and never persisted, so
 * boards written by older versions are checked too, and a result can't go stale
 * when a document is registered after the entry that cites it.
 */
export type EvidenceStatus =
  | "verified"          // quote is in the document (ignoring case, spacing, punctuation)
  | "shortened"         // "A ... B": every part is in the document, in order
  | "altered"           // nearly in the document, but the wording was changed
  | "not_found"         // quote is not in the document
  | "unknown_document"  // cited document was never registered on this board
  | "locator"           // a pointer such as "p. 12", not a quote, so it can't be checked
  | "too_short"         // in the document, but too little text to prove anything
  | "no_quote"          // document cited without any quote
  | "no_source";        // nothing cited at all

export interface EvidenceCheck {
  status: EvidenceStatus;
  document?: string;
  /** Closest passage in the document, when the quote is not an exact match. */
  nearest?: string;
}

const ALTERED_THRESHOLD = 0.85;
const NEAREST_THRESHOLD = 0.5;
/** Upper bound on fuzzy-alignment work (quote words x document words). */
const MAX_ALIGN_CELLS = 40_000_000;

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

/**
 * Drops punctuation and Markdown marks that don't carry meaning. Anything that could
 * change a value stays: currency signs, minus signs, "12.3", ".5" and "(5)".
 */
function withoutPunctuation(text: string): string {
  return text
    .replace(/[*_`]+/g, " ")
    .replace(/[.,;:!?"'](?!\p{N})/gu, " ")
    .replace(/(?<!\p{N})[()[\]](?!\p{N})/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalized text per document. Weak, so it is dropped with the board it came from. */
const cache = new WeakMap<Document, string>();
function docText(doc: Document): string {
  let t = cache.get(doc);
  if (t === undefined) cache.set(doc, (t = normalize(doc.text)));
  return t;
}

const plainCache = new WeakMap<Document, string>();
function docPlainText(doc: Document): string {
  let t = plainCache.get(doc);
  if (t === undefined) plainCache.set(doc, (t = withoutPunctuation(docText(doc))));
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

/**
 * Enough text to identify a passage: three words with some substance, or a figure
 * such as "$2.3M". "The" appears in every document and proves nothing.
 */
function isSubstantial(quote: string): boolean {
  if ((quote.match(/\p{N}/gu) ?? []).length >= 2) return true;
  // Scripts written without spaces: count characters instead of words.
  if ((quote.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu) ?? []).length >= 4) return true;
  const ws = words(quote);
  return ws.length >= 3 && ws.some(w => w.length >= 4);
}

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
  // Before matching: finding the words "Section 4" says nothing about what it contains.
  if (LOCATOR.test(quote)) return { status: "locator", document: doc.id };
  if (findWhole(text, quote) >= 0 || findWhole(docPlainText(doc), withoutPunctuation(quote)) >= 0) {
    return { status: isSubstantial(quote) ? "verified" : "too_short", document: doc.id };
  }

  // Shortened quote ("A ... B"): every part must be present, in order. Reported
  // as "shortened" because the words left out can change the meaning.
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
    if (inOrder) return { status: isSubstantial(parts.join(" ")) ? "shortened" : "too_short", document: doc.id, nearest: clip(text.slice(first, pos)) };
  }

  const q = words(quote), d = docTokens(doc);
  if (d.list.length === 0 || q.length * d.list.length > MAX_ALIGN_CELLS) return { status: "not_found", document: doc.id };
  const best = align(Uint32Array.from(q, w => d.vocab.get(w) ?? 0), d.ids);
  const passage = d.list.slice(best.start, best.end);
  const nearest = best.similarity >= NEAREST_THRESHOLD ? clip(passage.join(" ")) : undefined;
  return { status: best.similarity >= ALTERED_THRESHOLD ? "altered" : "not_found", document: doc.id, ...(nearest ? { nearest } : {}) };
}

function clip(s: string, max = 300): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** Documents matching a citation, by ID or, failing that, by name. */
export function resolveDocuments(bb: Blackboard, ref: string): Document[] {
  const byId = bb.documents.filter(d => d.id === ref);
  return byId.length ? byId : bb.documents.filter(d => d.name === ref);
}

const RANK: EvidenceStatus[] = ["verified", "shortened", "locator", "no_quote", "altered", "too_short", "not_found", "unknown_document"];

/**
 * Returns null when there is nothing to check: a gap, or reasoning that rests on
 * entries whose own quotes were found. An observation is by definition a sourced fact, so it needs a source.
 */
export function checkEntry(bb: Blackboard, e: Entry): EvidenceCheck | null {
  if (!e.source || (!e.source.document && !e.source.evidence)) {
    if (e.type === "gap") return null;
    return e.type !== "observation" && isGrounded(bb, e) ? null : { status: "no_source" };
  }
  const docs = resolveDocuments(bb, e.source.document);
  if (docs.length === 0) return { status: "unknown_document" };
  // Two documents can share a name; take the best result.
  return docs
    .map(d => checkQuote(d, e.source!.evidence))
    .sort((a, b) => RANK.indexOf(a.status) - RANK.indexOf(b.status))[0];
}

/** A shortened quote doesn't count: "is ... transferable" can hide the word "not". */
const isFound = (c: EvidenceCheck | null): boolean => c?.status === "verified";

/** Follows support links back to a quote that was found. `seen` stops circular support. */
function isGrounded(bb: Blackboard, e: Entry, seen = new Set<string>()): boolean {
  if (seen.has(e.id)) return false;
  seen.add(e.id);
  return bb.entries.some(o => o.status === "active" && o.supports_entries.includes(e.id)
    && (o.source ? isFound(checkEntry(bb, o)) : isGrounded(bb, o, seen)));
}

const FAILED = new Set<EvidenceStatus>(["altered", "too_short", "not_found", "unknown_document"]);

/**
 * Whether the entry must be fixed before it can be used. A missing source fails for an
 * observation. For reasoning, or a board with no documents to cite, it is a warning.
 */
export function isFailed(bb: Blackboard, e: Entry, c: EvidenceCheck | null = checkEntry(bb, e)): boolean {
  if (!c) return false;
  if (c.status === "no_source") return e.type === "observation" && bb.documents.length > 0;
  return FAILED.has(c.status);
}

/** BLACKBOARD_EVIDENCE=warn reports failed quotes without blocking convergence. */
export const evidenceBlocks = (): boolean => process.env.BLACKBOARD_EVIDENCE !== "warn";

export interface EvidenceFinding { entry: Entry; check: EvidenceCheck }

/**
 * Usable, but its evidence was not confirmed. On a board with no documents nothing can
 * be confirmed, so entries there are not singled out.
 */
export function needsCaution(bb: Blackboard, e: Entry): boolean {
  const check = checkEntry(bb, e);
  return check !== null && !isFound(check) && !isFailed(bb, e, check) && bb.documents.length > 0;
}

/**
 * Why `entry` may not change other entries or signals, or null if it may.
 * With a `target` it is being asked to replace that entry: a finding whose quote was
 * found can only be replaced by another whose quote was found.
 */
export function whyPowerless(bb: Blackboard, entry: Entry, target?: Entry): string | null {
  if (!evidenceBlocks()) return null;
  const check = checkEntry(bb, entry);
  if (check && isFailed(bb, entry, check)) return describeCheck(check).slice(2);
  if (target && isFound(checkEntry(bb, target)) && !isFound(check)) {
    return `${target.id} has a verified quote, so its replacement needs one too`;
  }
  if (entry.type === "gap" && bb.documents.length > 0 && !isFound(check)) {
    return "a gap records missing evidence, so it needs a verified quote to change anything else";
  }
  return null;
}

/** Active entries whose evidence failed, and those that deserve a second look. */
export function auditEvidence(bb: Blackboard): { failed: EvidenceFinding[]; warnings: EvidenceFinding[] } {
  const failed: EvidenceFinding[] = [], warnings: EvidenceFinding[] = [];
  for (const entry of bb.entries) {
    if (entry.status !== "active") continue;
    const check = checkEntry(bb, entry);
    if (!check || check.status === "verified") continue;
    (isFailed(bb, entry, check) ? failed : warnings).push({ entry, check });
  }
  return { failed, warnings };
}

export function describeCheck(c: EvidenceCheck): string {
  switch (c.status) {
    case "verified": return "✓ quote found in document";
    case "shortened": return "⚠ shortened quote: check that the words left out don't change the meaning";
    case "altered": return "✕ quote was changed from the document's wording";
    case "too_short": return "✕ quote too short to prove anything";
    case "no_source": return "⚠ no source cited";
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
