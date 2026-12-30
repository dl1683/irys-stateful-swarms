import type { Blackboard, Entry, Signal, EntrySource, BbSummary, ModelFamily } from "./types.js";
import { genEntryId, genSignalId } from "./store.js";

export function bbSummary(bb: Blackboard): BbSummary {
  const active = bb.entries.filter(e => e.status === "active");
  const typeCounts: Record<string, number> = {};
  for (const e of active) typeCounts[e.type] = (typeCounts[e.type] || 0) + 1;
  const openSigs = bb.signals.filter(s => s.status === "open");
  return {
    iteration: bb.iteration,
    total_entries: bb.entries.length,
    active_entries: active.length,
    entry_types: typeCounts,
    open_signals: openSigs.length,
    critical_signals: openSigs.filter(s => s.priority === "critical").length,
    documents: bb.documents.length,
    documents_unread: bb.documents.filter(d => d.read_status === "unread").length,
  };
}

export function addEntriesToBb(bb: Blackboard, rawEntries: unknown[], workerId: string, modelFamily?: ModelFamily): { newEntries: Entry[]; newSignals: Signal[]; rejected: string[] } {
  const rejected: string[] = [];
  const validTypes = new Set(["observation", "analysis", "calculation", "strategy", "gap"]);
  const newEntries: Entry[] = [];
  const newSignals: Signal[] = [];

  for (const raw of rawEntries) {
    if (typeof raw !== "object" || raw === null) continue;
    const ed = raw as Record<string, unknown>;

    let entryType = String(ed.type || "observation");
    if (!validTypes.has(entryType)) entryType = "observation";

    let conf = typeof ed.confidence === "number" ? ed.confidence : 0.7;
    conf = Math.max(0, Math.min(1, conf));

    let source: EntrySource | null = null;
    if (ed.source && typeof ed.source === "object") {
      const s = ed.source as Record<string, unknown>;
      source = {
        document: String(s.document || ""),
        section: String(s.section || ""),
        evidence: String(s.evidence || ""),
      };
    }

    const strList = (v: unknown): string[] => {
      if (!Array.isArray(v)) return [];
      return v.filter(x => typeof x === "string") as string[];
    };

    const entry: Entry = {
      id: genEntryId(),
      type: entryType as Entry["type"],
      label: String(ed.label || ""),
      content: String(ed.content || ""),
      source,
      confidence: conf,
      status: "active",
      tags: strList(ed.tags),
      created_by: workerId,
      iteration: bb.iteration,
      opens_questions: strList(ed.opens_questions),
      supports_entries: strList(ed.supports_entries),
      contradicts_entries: strList(ed.contradicts_entries),
      supersedes_entries: strList(ed.supersedes_entries),
      addresses_signals: strList(ed.addresses_signals),
      ...(modelFamily ? { model_family: modelFamily } : {}),
    };

    bb.entries.push(entry);
    newEntries.push(entry);

    for (const q of entry.opens_questions) {
      if (!q.trim()) continue;
      const exists = bb.signals.some(
        s => s.status === "open" && s.content.toLowerCase() === q.toLowerCase()
      );
      if (!exists) {
        const sig: Signal = {
          id: genSignalId(),
          type: "question",
          content: q,
          origin_entry: entry.id,
          priority: "medium",
          status: "open",
          addressed_by: null,
          iteration_created: bb.iteration,
        };
        bb.signals.push(sig);
        newSignals.push(sig);
      }
    }

    for (const cId of entry.contradicts_entries) {
      const target = bb.entries.find(e => e.id === cId);
      if (target && target.status === "active") {
        target.status = "disputed";
        target.confidence = Math.max(0, target.confidence - 0.15);
      }
    }

    for (const sId of [...entry.addresses_signals]) {
      const sig = bb.signals.find(s => s.id === sId);
      if (sig && sig.status === "open") {
        if (claimHeldByOther(sig, workerId)) {
          rejected.push(`${sId} is claimed by ${sig.claim!.worker_id} until ${sig.claim!.expires_at}`);
          entry.addresses_signals = entry.addresses_signals.filter(x => x !== sId); // don't persist a resolution that didn't happen
          continue;
        }
        sig.status = "addressed";
        sig.addressed_by = entry.id;
        sig.claim = null;
      }
    }

    for (const sId of entry.supersedes_entries) {
      const target = bb.entries.find(e => e.id === sId);
      if (target) target.status = "superseded";
    }

    if (entry.supersedes_entries.length) {
      for (const t of bb.entries) {
        if (t.status !== "disputed") continue;
        const stillContested = bb.entries.some(x => (x.status === "active" || x.status === "disputed") && x.contradicts_entries.includes(t.id));
        if (!stillContested) t.status = "active";
      }
    }

    for (const sId of entry.supports_entries) {
      const target = bb.entries.find(e => e.id === sId);
      if (target && target.status === "active") {
        target.confidence = Math.min(1, target.confidence + 0.05);
      }
    }
  }

  return { newEntries, newSignals, rejected };
}

export function entryDict(e: Entry): Record<string, unknown> {
  const d: Record<string, unknown> = {
    id: e.id, type: e.type, content: e.content,
    confidence: e.confidence, status: e.status,
    tags: e.tags, created_by: e.created_by, iteration: e.iteration,
  };
  if (e.label) d.label = e.label;
  if (e.source) d.source = e.source;
  if (e.opens_questions.length) d.opens_questions = e.opens_questions;
  if (e.supports_entries.length) d.supports_entries = e.supports_entries;
  if (e.contradicts_entries.length) d.contradicts_entries = e.contradicts_entries;
  if (e.supersedes_entries.length) d.supersedes_entries = e.supersedes_entries;
  if (e.addresses_signals.length) d.addresses_signals = e.addresses_signals;
  if (e.model_family) d.model_family = e.model_family;
  if (e.verified_by?.length) d.verified_by = e.verified_by;
  return d;
}

export function signalDict(s: Signal) {
  return {
    id: s.id, type: s.type, content: s.content,
    origin_entry: s.origin_entry, priority: s.priority,
    status: s.status, addressed_by: s.addressed_by,
    iteration_created: s.iteration_created,
    ...(s.claim && Date.parse(s.claim.expires_at) > Date.now() ? { claimed_by: s.claim.worker_id, claim_expires_at: s.claim.expires_at } : {}),
  };
}

export function docDict(d: { id: string; name: string; text: string; sections: string[]; sections_read: string[]; read_status: string }) {
  return {
    id: d.id, name: d.name, sections: d.sections,
    sections_read: d.sections_read, read_status: d.read_status,
    text_length: d.text.length,
  };
}

// ── Synthesis audit ───────────────────────────────────────────────────
// Irys's own near-miss runs lose graded facts *after* extraction: the fact is on
// the blackboard but never reaches the final answer. auditDraft checks a draft
// against trusted entries with zero LLM calls and lists what was dropped.
// ponytail: lexical matching (ids, amounts, proper names), add embeddings if paraphrase misses matter.

const SUFFIX = /[,.]?\s+(inc|llc|ltd|lp|llp|sa|ag|gmbh|plc|corp|co)\.?$/i;
const GENERIC = new Set(["as", "as of", "k", "ai", "the", "a", "an", "of", "and", "for", "to", "in", "on", "by", "with", "no", "number", "date", "address", "type", "name", "item", "action", "criterion", "completeness", "filing", "party", "contact", "registration", "license"]);

export function factTokens(text: string): string[] {
  const out = new Set<string>();
  // identifiers & amounts: anything with a digit, e.g. OH-2021-0109455, $6,000,000, 38%, §9-506
  for (const m of text.matchAll(/[$§]?\s?(?:[A-Za-z]+-)*[A-Za-z]*\d[\w,.\-/%]*/g)) {
    const t = m[0].replace(/[.,;:)]+$/, "").trim();
    const isContext = /^(FY|Q[1-4])?\s?(19|20)\d\d(-\d\d)?$/i.test(t) || /^[es]\d+$/.test(t); // years & entry ids are context, not facts
    if (t.replace(/\D/g, "").length >= 3 && !isContext) out.add(t.replace(/(\d)[kK]$/, "$1"));
  }
  // proper names: 2+ capitalised words in a row, e.g. "Petrov Family Holdings SA"
  for (const m of text.matchAll(/(?<![\p{L}\d])\p{Lu}[\p{L}\d&\-]*(?:[ ](?:\p{Lu}[\p{L}\d&\-]*|of|de|du|la|van|von)){1,6}(?:,? (?:Inc|LLC|Ltd|LP|LLP|Corp|Co)\b\.?)?/gu)) {
    if (/^\s*:/.test(text.slice(m.index! + m[0].length))) continue; // "Secured Party Name:" is a field label, not a fact
    const t = m[0].replace(/\s+(of|de|du|la|van|von)$/, "").replace(/^The /, "").replace(/\.$/, "").replace(/\s\p{Lu}$/u, ""); // "Elastic N" ← "Elastic N.V."
    const words = t.toLowerCase().split(/\s+/);
    // Skip date fragments ("As of December") and acronym shards ("K AI" from "10-K AI").
    const MONTHS = /^(january|february|march|april|may|june|july|august|september|october|november|december)$/;
    const real = words.filter(w => !GENERIC.has(w) && !MONTHS.test(w) && w.length > 1);
    if (words.length >= 2 && real.length >= 2 && !/\d/.test(t)) out.add(t);
  }
  return [...out];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const norm = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
// "$22.5M" / "$22.50 million" → "$22,500,000" so drafts that abbreviate amounts still match exactly.
const expandMoney = (s: string) => s.replace(/\$\s?(\d{1,3}(?:\.\d+)?)\s?(mm|m|million|bn|b|billion)\b/gi,
  (_, n, u) => "$" + Math.round(parseFloat(n) * (/^b/i.test(u) ? 1e9 : 1e6)).toLocaleString("en-US"));
// Durations ("4 months", "8+4 months") carry graded terms but have <3 digits, so factTokens skips them.
const durations = (t: string) => [...t.matchAll(/(?<![\d.,])(\d{1,3}(?:\s?\+\s?\d{1,3})?)[- ](month|year|week|day)s?\b/gi)]
  .map(m => `${m[1].replace(/\s/g, "")} ${m[2].toLowerCase()}s`);
const NUMWORD: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12" };
// Deviation language marks the facts a reviewer most needs ("fee is $50,000, whereas the letter requires $150,000").
// Rank rule frozen in work/gate/rank_rule.txt before validation; measured there, change only with a re-measure.
const DEVIATION = /\b(whereas|conflicts? with|discrepan|deviat|inconsisten|instead of|compared to|versus|vs\.?|increase[sd]? from|reduc(?:ed|tion) from|differs?|rather than)\b/i;

/** Ids the board itself points at: cited by strategy/gap text, resolving a signal, or linked by another entry. */
function referencedIds(bb: Blackboard) {
  const ids = new Set<string>();
  for (const e of bb.entries) {
    if (e.type === "strategy" || e.type === "gap") for (const m of e.content.matchAll(/\be\d+\b/g)) ids.add(m[0]);
    for (const i of [...(e.supports_entries || []), ...(e.contradicts_entries || []), ...(e.supersedes_entries || [])]) ids.add(i);
  }
  for (const s of bb.signals || []) if (s.addressed_by) ids.add(s.addressed_by);
  return ids;
}

/**
 * Facts on the blackboard that the draft omits, ranked as a review queue (top `limit`, default 5):
 * referenced entries first, then deviation language, then most missing tokens. A ranked queue, not a
 * gate: on Irys's all-pass controls most unranked drops are benign boilerplate (work/gate/audit20_labels.json).
 */
export function auditDraft(bb: Blackboard, draft: string, minConfidence = 0.8, limit = 5) {
  const d = norm(expandMoney(draft));
  const dw = d.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/g, w => NUMWORD[w]);
  const hasDuration = (t: string) => {
    const [n, unit] = t.split(" ");
    return new RegExp(`(?<![\\d.])${n.replace("+", "\\s?\\+\\s?")}\\s?(?:\\(\\d+\\)\\s?)?[- ]${unit.slice(0, -1)}`).test(dw);
  };
  const present = (t: string) => new RegExp(`(^|[^\\p{L}\\d])${esc(norm(t))}($|[^\\p{L}\\d])`, "u").test(d);
  // A name counts as present if its last 2+ words are ("Debtor Pinnacle Coatings" ⇐ "Pinnacle Coatings").
  // A name counts as present if its distinctive core is: "Cisco Systems, Inc" ⇐ "Cisco",
  // "Debtor Pinnacle Coatings" ⇐ "Pinnacle Coatings". Numbers must match exactly.
  const has = (t: string) => {
    if (present(t)) return true;
    if (/\d/.test(t)) return false;
    const w = t.replace(SUFFIX, "").split(" ");
    for (let i = 0; i < w.length; i++) for (let j = i + 1; j <= w.length; j++) {
      const span = w.slice(i, j);
      const distinctive = span.length >= 2 || (span[0].length >= 5 && !GENERIC.has(span[0].toLowerCase()) && i === 0);
      if (distinctive && present(span.join(" "))) return true;
    }
    return false;
  };
  const refs = referencedIds(bb);
  const dropped: Array<{ entry_id: string; label: string; content: string; missing: string[]; confidence: number; referenced: boolean; deviation: boolean }> = [];
  let checked = 0;
  for (const e of bb.entries) {
    if (e.status !== "active" || e.confidence < minConfidence || e.type === "strategy" || e.type === "gap") continue;
    const toks = factTokens(e.content), durs = durations(e.content);
    if (!toks.length && !durs.length) continue;
    checked++;
    const missing = [...toks.filter(t => !has(t)), ...durs.filter(t => !hasDuration(t))];
    if (missing.length) dropped.push({ entry_id: e.id, label: e.label, content: e.content, missing, confidence: e.confidence,
      referenced: refs.has(e.id), deviation: DEVIATION.test(e.content) });
  }
  dropped.sort((a, b) => +b.referenced - +a.referenced || +b.deviation - +a.deviation || b.missing.length - a.missing.length || b.confidence - a.confidence);
  return { checked, dropped: dropped.slice(0, limit), dropped_total: dropped.length,
    coverage: checked ? Math.round(100 * (checked - dropped.length) / checked) : 100 };
}

// Entity-name variants: "Zenith Petrochem Industries LLC" vs "Zenith Petrochemical Industries LLC".
// In legal/financial review these are exactly the discrepancies graders ask to be flagged,
// and they sit silently on the blackboard because no entry links them.
const lev = (a: string, b: string) => {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]; dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return dp[b.length];
};

/**
 * Name variants, grounded in source quotes: both spellings must appear in some entry's
 * source.evidence (a model's paraphrase is not a variant), compared case-insensitively, and
 * differ in exactly one word by a prefix or ≤2 edits. On examples/ this cut pairs 17 → 2,
 * both graded failures (C-012, C-067), 0 on the all-pass controls (work/gate/unbacked_and_variants.mjs).
 */
export function nameVariants(bb: Blackboard) {
  const seen = new Map<string, { display: string; entries: Set<string>; inEvidence: boolean }>();
  const names = (t: string) => factTokens(t).filter(n => !/\d/.test(n) && n.split(" ").length >= 3);
  for (const e of bb.entries) {
    if (e.status === "retracted" || e.status === "superseded") continue;
    const evid = e.source?.evidence || "";
    const quoted = new Set(names(evid).map(n => n.toLowerCase()));
    for (const t of [...names(e.content), ...names(evid)]) {
      const key = t.toLowerCase();
      if (!seen.has(key)) seen.set(key, { display: t, entries: new Set(), inEvidence: false });
      const rec = seen.get(key)!;
      rec.entries.add(e.id);
      if (quoted.has(key)) rec.inEvidence = true;
    }
  }
  const keys = [...seen.keys()].filter(k => seen.get(k)!.inEvidence);
  const pairs: Array<{ a: string; b: string; kind: string; entries_a: string[]; entries_b: string[] }> = [];
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) {
    const ka = keys[i], kb = keys[j], ca = ka.replace(SUFFIX, ""), cb = kb.replace(SUFFIX, "");
    let kind = "";
    if (ca === cb && SUFFIX.test(ka) !== SUFFIX.test(kb)) kind = "legal suffix missing";
    else if (ca !== cb) {
      const wa = ca.split(" "), wb = cb.split(" ");
      const diffs = wa.length === wb.length && wa[0] === wb[0] && wa.at(-1) === wb.at(-1) ? wa.map((w, k) => [w, wb[k]]).filter(([x, y]) => x !== y) : [];
      if (diffs.length === 1) {
        const [w1, w2] = diffs[0], minLen = Math.min(w1.length, w2.length), d = lev(w1, w2);
        if (minLen >= 5 && (w1.startsWith(w2) || w2.startsWith(w1) || d <= 2) && w1.replace(/s$/, "") !== w2.replace(/s$/, "")) kind = "spelling differs";
      }
    }
    const ra = seen.get(ka)!, rb = seen.get(kb)!;
    if (kind) pairs.push({ a: ra.display, b: rb.display, kind, entries_a: [...ra.entries].slice(0, 5), entries_b: [...rb.entries].slice(0, 5) });
  }
  return pairs;
}

// ── Unbacked figures & citations ──────────────────────────────────────
// The reverse of auditDraft: $ / % figures and case / filing ids in the draft that no entry,
// source quote or document contains. A figure computable from two figures quoted next to it
// (sum, difference, product, ratio, gross-up) is derived, not invented. Measured on examples/
// by hand labels (work/gate/unbacked_labels.json): 28/33 remaining figures real, 13/13 citations
// fabricated, 0 citation flags and ≤2 figure flags on the all-pass controls.
// ponytail: 2-operand arithmetic only; chained calculations are still flagged.

type Fig = { kind: "$" | "%" | "int" | "count"; raw: string; num: number; mult: number; absVal: number; ctx?: string };
const MULT: Record<string, number> = { billion: 1e9, bn: 1e9, b: 1e9, million: 1e6, mm: 1e6, mn: 1e6, m: 1e6, thousand: 1e3, k: 1e3 };
const NUM_RE = /\b([0-9][0-9,]*(?:\.[0-9]+)?)\b/g;
const num = (s: string) => parseFloat(s.replace(/,/g, ""));
const isYear = (n: number) => Number.isInteger(n) && n >= 1990 && n <= 2035;

function extractFigures(text: string): Fig[] {
  const figs: Fig[] = [];
  const ctx = (i: number, len: number) => text.slice(Math.max(0, i - 260), i + len + 260);
  const cur = /(?:\(\s*\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\)|\$\s*\(\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\)|(-?)\$\s*([0-9][0-9,]*(?:\.[0-9]+)?))(?:\s*(billion|million|thousand|bn|mm|mn|[bmk])\b)?/gi;
  for (const m of text.matchAll(cur)) {
    const i = m.index!, end = i + m[0].length;
    if (/^\s*\\(?:times|text|div|frac|rightarrow|ge|le)/.test(text.slice(end, end + 12)) || /\\(?:rightarrow|ge|le)\s*$/.test(text.slice(Math.max(0, i - 15), i))) continue; // LaTeX working
    const n = num(m[1] || m[2] || m[4]);
    if (isNaN(n)) continue;
    const mult = MULT[(m[5] || "").toLowerCase()] || 1;
    figs.push({ kind: "$", raw: m[0].replace(/,+$/, "").trim(), num: n, mult, absVal: n * mult, ctx: ctx(i, m[0].length) });
  }
  for (const m of text.matchAll(/(?:\(\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*%\s*\)|\(\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\)\s*%|(-?)\b([0-9][0-9,]*(?:\.[0-9]+)?)\s*%)/g)) {
    const n = num(m[1] || m[2] || m[4]);
    if (isNaN(n)) continue;
    const isRange = /[0-9]\s*$/.test(text.slice(Math.max(0, m.index! - 8), m.index!)) && m[3] === "-";
    figs.push({ kind: "%", raw: isRange ? m[0].replace(/^-/, "").trim() : m[0].trim(), num: n, mult: 1, absVal: n, ctx: ctx(m.index!, m[0].length) });
  }
  return figs;
}

// Strict scope: EC merger cases and filing/deal reference ids. Statute sections (§, U.S.C.) are
// excluded: they are legitimately cited from legal knowledge, not from the documents.
const CITATION = /\b(?:M\.\d{4,5}|OH-\d{4}-\d{5,8}|JL-\d{4}-\d{4,6}|TL-\d{4}-\d{4,6}|CA-\d{4}-\d{3,6}|LC-\d{4,6}-[A-Z0-9]+|\d{4}-\d{7}(?:-\d)?)\b/g;

/** Bare numbers ≥100 in an entry, as both $ and count operands (entries often omit the "$"). */
const bareOperands = (t: string): Fig[] => [...t.matchAll(NUM_RE)].map(m => num(m[1]))
  .filter(n => !isNaN(n) && n >= 100 && !isYear(n))
  .flatMap(n => [{ kind: "$", raw: String(n), num: n, mult: 1, absVal: n }, { kind: "count", raw: String(n), num: n, mult: 1, absVal: n }] as Fig[]);

function boardIndex(bb: Blackboard) {
  const entryText = (e: Entry) => `${e.content} ${e.source?.evidence || ""}`;
  const all = [...bb.entries.map(e => `${entryText(e)} ${e.source?.section || ""}`), ...(bb.documents || []).map(d => d.text || "")].join("\n");
  const rawNums = new Set<number>(), tableNums = new Set<number>();
  for (const m of all.matchAll(NUM_RE)) {
    const n = num(m[1]);
    if (isNaN(n)) continue;
    rawNums.add(n);
    if (n >= 100 || /[,.]/.test(m[1])) tableNums.add(n);
  }
  const typed = bb.entries.map(e => ({ id: e.id, figs: [...extractFigures(entryText(e)), ...bareOperands(entryText(e))] })).filter(t => t.figs.length >= 2);
  return { all, entryText, rawNums, tableNums, dollars: extractFigures(all).filter(f => f.kind === "$").map(f => f.absVal),
    norm: all.replace(/\s+/g, "").toLowerCase(), byId: new Map(bb.entries.map(e => [e.id, e])), typed, entries: bb.entries };
}
type Idx = ReturnType<typeof boardIndex>;

const halfUlp = (raw: string) => 0.55 * Math.pow(10, -((raw.match(/\.([0-9]+)/)?.[1].length) || 0));

function backed(f: Fig, idx: Idx) {
  if (f.kind === "%") return [...idx.rawNums].some(n => Math.abs(n - f.num) < 1e-6 || Math.abs(n * 100 - f.num) < 0.05);
  const tol = Math.max(1e-6, halfUlp(f.raw) * f.mult), scales = [1, 1e3, 1e6, 1e9];
  return idx.dollars.some(v => Math.abs(v - f.num) < 1e-6 || scales.some(s => Math.abs(f.absVal - v * s) <= tol))
    || idx.rawNums.has(f.num)
    || [...idx.tableNums].some(n => scales.some(s => Math.abs(f.absVal - n * s) <= tol));
}

/** Does target = a ⊕ b for one 2-operand relation? Returns the formula, or null. */
function derives(a: Fig, b: Fig, t: Fig): string | null {
  const h = halfUlp(t.raw);
  if (t.kind === "$") {
    if (t.absVal <= 0) return null;
    const tol = Math.max(1e-2, h * t.mult), hit = (v: number) => Math.abs(v - t.absVal) <= tol;
    if (a.kind === "$" && b.kind === "$") for (const [x, y] of [[a.absVal, b.absVal], [a.num * 1e6, b.num * 1e6], [a.num * 1e3, b.num * 1e3]]) {
      if (hit(x + y)) return `${a.raw} + ${b.raw}`;
      if (x !== y && hit(Math.abs(x - y))) return `|${a.raw} - ${b.raw}|`;
    }
    const pair = (k1: Fig["kind"], k2: Fig["kind"]) => a.kind === k1 && b.kind === k2 ? [a, b] : a.kind === k2 && b.kind === k1 ? [b, a] : null;
    const dp = pair("$", "%");
    if (dp) { const [d, p] = dp;
      for (const v of [d.absVal, d.num * 1e6, d.num * 1e3, d.num]) {
        if (hit(v * p.num / 100)) return `${d.raw} * ${p.raw}`;
        if (p.num > 0 && p.num < 100 && hit(v / (1 - p.num / 100))) return `${d.raw} / (1 - ${p.raw})`;
      } }
    const di = pair("$", "int");
    if (di && hit(di[0].absVal * di[1].num)) return `${di[0].raw} * ${di[1].num}`;
  } else if (t.kind === "%") {
    const tol = Math.max(1e-3, h), hit = (v: number) => Math.abs(v - t.num) <= tol;
    if (a.kind === "%" && b.kind === "%") {
      if (hit(a.num + b.num)) return `${a.raw} + ${b.raw}`;
      if (a.num !== b.num && hit(Math.abs(a.num - b.num))) return `|${a.raw} - ${b.raw}|`;
    }
    const ratios = (x: number, y: number, rx: string, ry: string) => {
      const diff = Math.abs(x - y);
      if (y > 0 && hit(x / y * 100)) return `${rx} / ${ry}`;
      if (x > 0 && hit(y / x * 100)) return `${ry} / ${rx}`;
      if (diff > 0 && y > 0 && hit(diff / y * 100)) return `|${rx}-${ry}| / ${ry}`;
      if (diff > 0 && x > 0 && hit(diff / x * 100)) return `|${rx}-${ry}| / ${rx}`;
      return null;
    };
    if (a.kind === "$" && b.kind === "$") return ratios(a.absVal, b.absVal, a.raw, b.raw) || ratios(a.num, b.num, a.raw, b.raw);
    if (a.kind === "count" && b.kind === "count") return ratios(a.num, b.num, String(a.num), String(b.num));
  }
  return null;
}

/** A figure is derived only if its operands are anchored: quoted beside it, in an entry it cites, or both in one entry whose numbers also appear beside it. */
function derivedFrom(f: Fig, idx: Idx): string | null {
  const ctx = f.ctx || "";
  const near = extractFigures(ctx).filter(c => c.raw !== f.raw && Math.abs(c.absVal - f.absVal) > 1e-2);
  const cands: Fig[] = near.filter(c => backed(c, idx));
  if (/\bEBITDA\b/i.test(ctx)) for (const e of idx.entries) if (/\bEBITDA\b/i.test(e.content)) cands.push(...extractFigures(e.content).filter(c => c.kind === "$"));
  const YEARS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5 };
  for (const m of ctx.matchAll(/\b(five|four|three|two)-year\b/gi)) { const n = YEARS[m[1].toLowerCase()]; cands.push({ kind: "int", raw: m[0], num: n, mult: 1, absVal: n }); }
  for (const m of ctx.matchAll(/\b(e\d+)\b/g)) { const e = idx.byId.get(m[1]); if (e) cands.push(...extractFigures(idx.entryText(e)), ...bareOperands(idx.entryText(e))); }
  const nearHas = (x: Fig) => near.some(c => Math.abs(c.absVal - x.absVal) <= 1e-2 || Math.abs(c.num - x.num) <= 1e-2);
  for (const te of idx.typed) for (let i = 0; i < te.figs.length; i++) for (let j = i + 1; j < te.figs.length; j++) {
    const r = derives(te.figs[i], te.figs[j], f);
    if (r && (ctx.includes(te.id) || (nearHas(te.figs[i]) && nearHas(te.figs[j])))) return `anchored_entry(${te.id}): ${r}`;
  }
  for (let i = 0; i < cands.length; i++) for (let j = i + 1; j < cands.length; j++) { const r = derives(cands[i], cands[j], f); if (r) return `local_or_cited: ${r}`; }
  return null;
}

export function auditUnbacked(bb: Blackboard, draft: string) {
  const idx = boardIndex(bb);
  const groups = new Map<string, Fig[]>();
  for (const f of extractFigures(draft)) if (!backed(f, idx)) (groups.get(f.raw) || groups.set(f.raw, []).get(f.raw)!).push(f);
  const unbackedFigures: Array<{ raw: string; kind: string; count: number; derived: string | null; sample_context: string }> = [];
  const suppressedDerived: typeof unbackedFigures = [];
  for (const [raw, list] of groups) {
    let derived: string | null = null;
    for (const f of list) if ((derived = derivedFrom(f, idx))) break;
    const item = { raw, kind: list[0].kind, count: list.length, derived, sample_context: (list[0].ctx || "").slice(160, 360) };
    (derived ? suppressedDerived : unbackedFigures).push(item);
  }
  const cites = new Map<string, { raw: string; count: number; sample_context: string }>();
  for (const m of draft.matchAll(CITATION)) {
    const raw = m[0].replace(/[.,;:)]+$/, "");
    if (idx.norm.includes(raw.toLowerCase())) continue;
    if (!cites.has(raw)) cites.set(raw, { raw, count: 0, sample_context: draft.slice(Math.max(0, m.index! - 100), m.index! + raw.length + 100) });
    cites.get(raw)!.count++;
  }
  return { unbackedFigures, suppressedDerived, unbackedCitations: [...cites.values()] };
}

// ── Multi-agent coordination ──────────────────────────────────────────

const claimHeldByOther = (sig: Signal, workerId: string) =>
  !!sig.claim && sig.claim.worker_id !== workerId && Date.parse(sig.claim.expires_at) > Date.now();

/**
 * Lease an open signal so parallel agents don't duplicate work. Expiry frees it; it never closes it.
 * Advisory, keyed by worker_id: an agent whose lease expired and was re-claimed is refused, but
 * there is no fencing token. ponytail: add a per-claim token if exclusive work ever matters.
 */
export function claimSignal(bb: Blackboard, signalId: string, workerId: string, ttlSeconds = 300) {
  const sig = bb.signals.find(s => s.id === signalId);
  if (!sig) return { claimed: false, reason: "not_found" as const };
  if (sig.status !== "open") return { claimed: false, reason: "not_open" as const, status: sig.status };
  if (claimHeldByOther(sig, workerId)) return { claimed: false, reason: "already_claimed" as const, holder: sig.claim!.worker_id, expires_at: sig.claim!.expires_at };
  const ttl = Math.max(10, Math.min(3600, ttlSeconds));
  sig.claim = { worker_id: workerId, expires_at: new Date(Date.now() + ttl * 1000).toISOString() };
  return { claimed: true, signal_id: sig.id, expires_at: sig.claim.expires_at };
}

/** Record that an agent from a *different* model family checked an entry against its source. */
export function verifyEntry(bb: Blackboard, entryId: string, workerId: string, family: ModelFamily, evidence: string) {
  const e = bb.entries.find(x => x.id === entryId);
  if (!e) return { verified: false, reason: "entry not found" };
  if (e.status === "retracted" || e.status === "superseded") return { verified: false, reason: `entry is ${e.status}` };
  if (e.created_by === workerId) return { verified: false, reason: "self-verification does not count" };
  if (!e.model_family) return { verified: false, reason: "entry has no model_family; author must declare one" };
  if (family === e.model_family) return { verified: false, reason: `same model family (${family}) — needs an independent family` };
  if (!evidence.trim()) return { verified: false, reason: "evidence (quote or locator from the source) is required" };
  if (bb.entries.some(x => x.created_by === workerId && x.model_family && x.model_family !== family))
    return { verified: false, reason: `${workerId} already wrote entries as a different model family` };
  // If the cited source is registered on the board, the evidence must actually be in it.
  const doc = e.source && bb.documents.find(d => d.id === e.source!.document || d.name === e.source!.document);
  if (!doc && bb.documents.length) return { verified: false, reason: "entry cites no registered document; nothing to check the evidence against" };
  if (doc && !norm(doc.text).includes(norm(evidence).replace(/^["']|["']$/g, "")))
    return { verified: false, reason: `evidence not found in ${doc.name}; quote the source verbatim` };
  e.verified_by ??= [];
  if (e.verified_by.some(v => v.model_family === family)) return { verified: false, reason: `already verified by a ${family} agent` };
  e.verified_by.push({ worker_id: workerId, model_family: family, evidence, at: new Date().toISOString() });
  return { verified: true, verdict: verdict(bb, e) };
}

/**
 * Derived, never voted: "verified" = active + checked by another family + nothing contradicts it.
 * "disputed" = an active entry contradicts it. Everything else is "unverified".
 */
export function verdict(bb: Blackboard, e: Entry): "verified" | "disputed" | "unverified" {
  // From live links, not the latched status: a superseded/retracted contradictor no longer disputes.
  // Two-way: if B contradicts A, neither is settled until one is superseded or retracted.
  const live = (x: Entry) => x.status === "active" || x.status === "disputed";
  const contradicted = bb.entries.some(x => live(x) && x.contradicts_entries.includes(e.id))
    || e.contradicts_entries.some(id => { const t = bb.entries.find(x => x.id === id); return !!t && live(t); });
  if (contradicted) return "disputed";
  return live(e) && e.verified_by?.some(v => v.model_family !== e.model_family) ? "verified" : "unverified";
}

/**
 * Variants the draft never flags. In diligence work a name mismatch across documents is itself
 * a finding ("beneficiary name inconsistency"), so mentioning both spellings isn't enough:
 * they must appear together with discrepancy language.
 */
const FLAG_WORDS = /discrepan|inconsisten|mismatch|variant|variation|differ|does not match|not match|conflict|error/;
export function unflaggedVariants(bb: Blackboard, draft: string, window = 300) {
  const d = norm(draft);
  const near = (a: string, b: string) => {
    for (let i = d.indexOf(a); i !== -1; i = d.indexOf(a, i + 1)) {
      const ctx = d.slice(Math.max(0, i - window), i + a.length + window);
      if (ctx.replace(a, "").includes(b) && FLAG_WORDS.test(ctx)) return true;
    }
    return false;
  };
  return nameVariants(bb).filter(v => {
    const a = norm(v.a), b = norm(v.b);
    return !(near(a, b) || near(b, a));
  });
}
