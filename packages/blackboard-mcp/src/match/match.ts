import { factsOf, minus, showFact, type Facts } from "./facts.js";
import { isTableText, pageOf, sliceText, tokenize, type ParsedDoc, type Segment, type Token } from "./text.js";

export type Verdict =
  /** The quoted words, and the clause around them, are unchanged. */
  | "holds"
  /** Wording changed; amounts, negations and conditions did not. */
  | "reworded"
  /** The matching clause now says something different. */
  | "changed"
  /** We cannot tell. A person has to look. */
  | "review";

export interface Clause {
  text: string;
  page: number | null;
}

export interface MatchResult {
  verdict: Verdict;
  reason: string;
  old: Clause;
  new: Clause | null;
  /** 0 to 1, how alike the two clauses are */
  similarity: number;
  removed: string[];
  added: string[];
  /** Amounts or negations differ, not only the phrasing */
  termsDiffer: boolean;
}

const isNum = (t: string) => /^\d/.test(t);

/** Joins tokens so that line-break hyphenation and spacing cannot hide a match, but 5|10 never equals 51|0. */
function squash(tokens: Token[]): { s: string; at: number[] } {
  let s = "";
  const at: number[] = [];
  tokens.forEach((tk, i) => {
    const sep = i > 0 && isNum(tk.t) && isNum(tokens[i - 1]!.t) ? "|" : "";
    for (let k = 0; k < sep.length + tk.t.length; k++) at.push(i);
    s += sep + tk.t;
  });
  return { s, at };
}

function findExact(quote: Token[], doc: ParsedDoc): Segment[] {
  if (!quote.length) return [];
  const q = squash(quote).s;
  const d = squash(doc.tokens);
  const hits: Segment[] = [];
  for (let i = d.s.indexOf(q); i !== -1; i = d.s.indexOf(q, i + 1)) {
    const before = d.s[i - 1] ?? "";
    const after = d.s[i + q.length] ?? "";
    // "20%" must not match inside "120%"
    if (/\d/.test(q[0]!) && /[\d.]/.test(before)) continue;
    if (/\d/.test(q.at(-1)!) && /[\d.]/.test(after)) continue;
    hits.push({ from: d.at[i]!, to: d.at[i + q.length - 1]! + 1 });
  }
  return hits;
}

/** Grow a hit to the whole clause it sits in. */
function enclosing(doc: ParsedDoc, hit: Segment): Segment {
  const inside = doc.segments.filter((s) => s.to > hit.from && s.from < hit.to);
  return { from: Math.min(hit.from, inside[0]?.from ?? hit.from), to: Math.max(hit.to, inside.at(-1)?.to ?? hit.to) };
}

const STOP = new Set("the of a an to in and or for is be by on as with this that shall will such under any at from which are it its".split(" "));

export class Matcher {
  private df = new Map<string, number>();
  private windows: Array<{ seg: Segment; bag: Set<string> }> = [];
  readonly oldDoc: ParsedDoc;
  readonly newDoc: ParsedDoc;

  constructor(oldDoc: ParsedDoc, newDoc: ParsedDoc) {
    this.oldDoc = oldDoc;
    this.newDoc = newDoc;
    for (const s of newDoc.segments) for (const t of this.bag(newDoc.tokens.slice(s.from, s.to))) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    // Clause splitting differs between layouts, so also try neighbours joined together.
    newDoc.segments.forEach((s, i) => {
      for (let n = 0; n < 3 && newDoc.segments[i + n]; n++) {
        const seg = { from: s.from, to: newDoc.segments[i + n]!.to };
        if (n > 0 && seg.to - seg.from > 160) break;
        this.windows.push({ seg, bag: this.bag(newDoc.tokens.slice(seg.from, seg.to)) });
      }
    });
  }

  /** Words only: comparing on numbers would hide exactly the changes we look for. */
  private bag(tokens: Token[]): Set<string> {
    return new Set(tokens.map((x) => x.t).filter((t) => t.length > 1 && !isNum(t) && !STOP.has(t)));
  }

  private similarity(a: Set<string>, b: Set<string>): number {
    const w = (t: string) => Math.log(1 + this.newDoc.segments.length / (this.df.get(t) ?? 0.5));
    let shared = 0, wa = 0, wb = 0;
    for (const t of a) { wa += w(t); if (b.has(t)) shared += w(t); }
    for (const t of b) wb += w(t);
    return wa + wb === 0 ? 0 : (2 * shared) / (wa + wb);
  }

  /**
   * Policies hold near-identical clauses side by side (migration and portability,
   * individual and floater limits). If one is deleted, its twin must not pass as the
   * replacement: a clause that was already elsewhere in the old document is not new.
   */
  private isTwin(seg: Segment, oldSeg: Segment): boolean {
    const tokens = this.newDoc.tokens.slice(seg.from, seg.to);
    return tokens.length >= 6 && findExact(tokens, this.oldDoc).some((h) => h.to <= oldSeg.from || h.from >= oldSeg.to);
  }

  private best(oldSeg: Segment): { seg: Segment; sim: number } | null {
    const tokens = this.oldDoc.tokens.slice(oldSeg.from, oldSeg.to);
    const bag = this.bag(tokens);
    const facts = factsOf(tokens);
    const ranked: Array<{ seg: Segment; sim: number; rank: number }> = [];
    for (const w of this.windows) {
      const sim = this.similarity(bag, w.bag);
      if (sim < 0.2) continue;
      // Among near-equal wordings, prefer the clause whose amounts agree.
      const f = factsOf(this.newDoc.tokens.slice(w.seg.from, w.seg.to));
      const agree = facts.values.size ? 1 - minus(facts.values, f.values).length / facts.values.size : 0;
      const rank = sim + 0.05 * agree;
      ranked.push({ seg: w.seg, sim, rank });
    }
    ranked.sort((x, y) => y.rank - x.rank);
    for (const r of ranked.slice(0, 12)) {
      const seg = this.trim(r.seg, bag);
      if (!this.isTwin(seg, oldSeg)) return { seg, sim: r.sim };
    }
    return null;
  }

  private clause(doc: ParsedDoc, seg: Segment): Clause {
    return { text: sliceText(doc, seg), page: pageOf(doc, seg) };
  }

  /** Does this quote from the old document still hold in the new one? */
  check(quote: string): MatchResult {
    const q = tokenize(quote);
    const oldHit = findExact(q, this.oldDoc)[0];
    const base = { old: { text: quote.trim(), page: null as number | null }, new: null, similarity: 0, removed: [], added: [], termsDiffer: false };
    if (!oldHit) return { ...base, verdict: "review", reason: "The saved quote could not be found in the old document, so it cannot be compared." };

    const oldSeg = enclosing(this.oldDoc, oldHit);
    const old = this.clause(this.oldDoc, oldSeg);
    const oldTokens = this.oldDoc.tokens.slice(oldSeg.from, oldSeg.to);

    const hits = findExact(q, this.newDoc);
    if (hits.length) {
      // The quote survives. Check whether the clause around it gained or lost a condition.
      const results = hits.map((h) => this.compareAround(oldHit, oldSeg, h));
      const best = results.find((r) => r.cmp.same) ?? results[0]!;
      const result = { old, new: this.clause(this.newDoc, best.seg), similarity: 1, removed: best.cmp.removed, added: best.cmp.added, termsDiffer: best.cmp.termsDiffer };
      return best.cmp.same
        ? { ...result, verdict: "holds", reason: "The quoted words are the same, and no amount or condition around them changed." }
        : { ...result, verdict: "review", reason: `The quoted words are still there, but the text around them changed (${best.cmp.why}).` };
    }

    const best = this.best(oldSeg);
    if (!best || best.sim < 0.3) return { ...base, old, similarity: best?.sim ?? 0, verdict: "review", reason: "No matching clause was found in the new document. It may have been removed or moved into a table." };

    const cmp = this.compare(oldTokens, this.newDoc.tokens.slice(best.seg.from, best.seg.to), best.sim >= 0.85);
    const result = { old, new: this.clause(this.newDoc, best.seg), similarity: best.sim, removed: cmp.removed, added: cmp.added, termsDiffer: cmp.termsDiffer };
    if (cmp.same) {
      return best.sim >= 0.7
        ? { ...result, verdict: "reworded", reason: "The wording changed, but the amounts and conditions are the same." }
        : { ...result, verdict: "review", reason: "The closest clause has the same amounts but quite different wording." };
    }
    if (cmp.added.length + cmp.removed.length > 6) return { ...result, verdict: "review", reason: "This looks like a table that was laid out differently. Compare the figures by eye." };
    return cmp.termsDiffer && best.sim >= 0.5
      ? { ...result, verdict: "changed", reason: `The clause now differs: ${cmp.why}.` }
      : { ...result, verdict: "review", reason: `The closest clause may differ (${cmp.why}).` };
  }

  /** Walk outwards from the quote while both documents agree, then compare whatever is left of each clause. */
  private compareAround(oldHit: Segment, oldSeg: Segment, newHit: Segment) {
    const a = this.oldDoc.tokens;
    const b = this.newDoc.tokens;
    let { from: af, to: at } = oldHit;
    let { from: bf, to: bt } = newHit;
    while (af > oldSeg.from && bf > 0 && a[af - 1]!.t === b[bf - 1]!.t) { af--; bf--; }
    while (at < oldSeg.to && bt < b.length && a[at]!.t === b[bt]!.t) { at++; bt++; }
    const whole = enclosing(this.newDoc, { from: bf, to: bt });
    // For a quoted table row, neighbouring rows are not conditions on it.
    const row = isTableText(sliceText(this.oldDoc, oldHit));
    const around = (t: Token[]) => (row ? [] : t);
    const left = [around(a.slice(oldSeg.from, af)), around(b.slice(whole.from, bf))] as const;
    const right = [around(a.slice(at, oldSeg.to)), around(b.slice(bt, whole.to))] as const;
    const seg = { from: left[1].length ? whole.from : bf, to: right[1].length ? whole.to : bt };
    return { seg, cmp: this.compare([...left[0], ...right[0]], [...left[1], ...right[1]]) };
  }

  /** Drop joined-on neighbours that share almost nothing with the clause being matched. */
  private trim(seg: Segment, bag: Set<string>): Segment {
    const parts = this.newDoc.segments.filter((s) => s.from >= seg.from && s.to <= seg.to);
    const relevant = (s: Segment) => {
      const b = this.bag(this.newDoc.tokens.slice(s.from, s.to));
      return b.size > 0 && [...b].filter((t) => bag.has(t)).length / b.size >= 0.35;
    };
    while (parts.length > 1 && !relevant(parts[0]!)) parts.shift();
    while (parts.length > 1 && !relevant(parts.at(-1)!)) parts.pop();
    return { from: parts[0]?.from ?? seg.from, to: parts.at(-1)?.to ?? seg.to };
  }

  /** strict: the clauses are nearly identical, so even one extra “not” matters */
  private compare(a: Token[], b: Token[], strict = false) {
    const fa: Facts = factsOf(a);
    const fb: Facts = factsOf(b);
    // "180 days" against a clause cut off at "180": the figure is the same, but someone has to look.
    const gone = minus(fa.values, fb.values);
    const come = minus(fb.values, fa.values);
    const cut = gone.filter((v) => /^\d/.test(v) && come.includes(`#${parseFloat(v)}`));
    const removed = gone.filter((v) => !cut.includes(v));
    const added = come.filter((v) => !cut.some((c) => v === `#${parseFloat(c)}`));
    const scopeGone = minus(fa.scope, fb.scope);
    const scopeNew = minus(fb.scope, fa.scope);
    const negationChanged = strict ? fa.negations !== fb.negations : fa.negations > 0 !== fb.negations > 0;
    const valuesChanged = removed.length + added.length > 0;
    const why = [
      removed.length && `no longer says ${removed.map(showFact).join(", ")}`,
      added.length && `now says ${added.map(showFact).join(", ")}`,
      cut.length && `says ${cut.map((v) => `“${parseFloat(v)}” where it said “${v}”`).join(", ")}`,
      negationChanged && (fb.negations > fa.negations ? "now contains a “not” or “no”" : "a “not” or “no” is gone"),
      scopeGone.length && `“${scopeGone.join("”, “")}” is gone`,
      scopeNew.length && `“${scopeNew.join("”, “")}” is new`,
    ].filter(Boolean).join("; ");
    return { removed, added, termsDiffer: valuesChanged || negationChanged, why, same: why === "" };
  }
}
