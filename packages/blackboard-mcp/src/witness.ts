/**
 * Live Witness: facts that can check themselves.
 *
 * - Witnesses: cheap checks that a fact still holds (source quote, file, URL).
 * - Lineage: which entries rest on which, stated by the agent or inferred.
 * - Ripple: when a fact stops holding, everything resting on it becomes at_risk.
 * - Verify: check only the witnesses an answer rests on.
 *
 * No model calls. See LIVE_WITNESS.md.
 */
import { createHash } from "crypto";
import { readdir } from "fs/promises";
import { readText } from "./filetext.js";
import { resolve, relative, isAbsolute, join, basename, dirname } from "path";
import type { Blackboard, Entry, Signal, Witness, WitnessKind, WitnessState } from "./types.js";
import { genSignalId, PROJECT_DIR } from "./store.js";
import { DATE_SRC } from "./dates.js";
import { MAX_LINE, attachValue, reviseValue, recompute, formatValue, replaceValue, namesIn, statesValue, boardValues, evaluate, linesMoved, valuesOnLine } from "./reactive.js";

// ── Text helpers ──────────────────────────────────────────────────────

export function norm(t: string): string {
  return t.replace(/\s+/g, " ").trim().toLowerCase();
}

const AMENDED = "(?:amended|varied|restated|supplemented|modified)";
const AMENDMENT_NOTE = new RegExp(`,? as (?:further |last |most recently )?${AMENDED}(?:(?:,| and|, and) ${AMENDED})* (?:on|by|dated|as of|with effect from) ${DATE_SRC}`, "gi");

/**
 * Whether a pinned line is still in the source (both already passed through norm). A recital that only
 * gained "as amended and restated on 15 December 2026" still says what it said: the note records that
 * something changed, and the clause that changed is caught where it is.
 */
function stillThere(text: string, line: string): boolean {
  const l = norm(line);
  if (text.includes(l)) return true;
  const bare = l.replace(AMENDMENT_NOTE, "");
  return bare === l && text.replace(AMENDMENT_NOTE, "").includes(l);
}

/** Read a file inside the project, Word files included. */
export async function readProjectFile(path: string): Promise<{ path: string; text: string } | { error: string }> {
  const abs = insideProject(path);
  if (!abs) return { error: `${path} is outside the project` };
  try { return { path: relative(PROJECT_DIR, abs), text: await readText(abs) }; }
  catch (e) { return { error: `could not read ${path}: ${(e as Error).message}` }; }
}

export function sha256(t: string): string {
  return createHash("sha256").update(norm(t)).digest("hex");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    // keep block structure: one line per block or table row, cells separated by a tab
    .replace(/<\/?(?:p|div|li|ul|ol|tr|table|thead|tbody|h[1-6]|br|hr|section|article|header|footer|dt|dd|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<\/?(?:td|th)\b[^>]*>/gi, "\t")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, code: string) => {
      if (code[0] === "#") {
        const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[code.toLowerCase()] ?? m;
    });
}

const nowIso = () => new Date().toISOString();

/** Entries that can be put at risk when something they rest on changes. */
const LIVE = new Set<Entry["status"]>(["active", "disputed"]);
/** Entries whose truth has been withdrawn. */
const DEAD = new Set<Entry["status"]>(["stale", "superseded", "retracted"]);

export function isCited(e: Entry): boolean {
  return e.status === "active" && e.confidence >= 0.6;
}

// ── Lineage ───────────────────────────────────────────────────────────

interface Edge { id: string; inferred: boolean }

export interface Graph {
  /** id -> entries resting on it */
  dependents: Map<string, Map<string, boolean>>;
  /** id -> entries it rests on */
  premises: Map<string, Map<string, boolean>>;
}

function addEdge(g: Graph, premise: string, dependent: string, inferred: boolean) {
  if (premise === dependent) return;
  const d = g.dependents.get(premise) ?? new Map<string, boolean>();
  // An explicit link wins over an inferred one.
  d.set(dependent, (d.get(dependent) ?? true) && inferred);
  g.dependents.set(premise, d);
  const p = g.premises.get(dependent) ?? new Map<string, boolean>();
  p.set(premise, (p.get(premise) ?? true) && inferred);
  g.premises.set(dependent, p);
}

export function buildGraph(bb: Blackboard): Graph {
  const g: Graph = { dependents: new Map(), premises: new Map() };
  const ids = new Set(bb.entries.map(e => e.id));
  for (const e of bb.entries) {
    // A supports B: B rests on A.
    for (const t of e.supports_entries) if (ids.has(t)) addEdge(g, e.id, t, false);
    for (const p of e.derived_from ?? []) if (ids.has(p)) addEdge(g, p, e.id, false);
    for (const p of e.inferred_from ?? []) if (ids.has(p)) addEdge(g, p, e.id, true);
  }
  return g;
}

function walk(start: string[], next: Map<string, Map<string, boolean>>): Map<string, { depth: number; inferred: boolean }> {
  const seen = new Map<string, { depth: number; inferred: boolean }>();
  const queue: Array<{ id: string; depth: number; inferred: boolean }> = start.map(id => ({ id, depth: 0, inferred: false }));
  const roots = new Set(start);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const [nid, inf] of next.get(cur.id) ?? []) {
      if (roots.has(nid)) continue;
      const inferred = cur.inferred || inf;
      const prev = seen.get(nid);
      // Prefer the shortest path, and a fully explicit path over an inferred one.
      if (prev && (prev.depth < cur.depth + 1 || (prev.depth === cur.depth + 1 && !prev.inferred))) continue;
      seen.set(nid, { depth: cur.depth + 1, inferred });
      queue.push({ id: nid, depth: cur.depth + 1, inferred });
    }
  }
  return seen;
}

export function descendants(g: Graph, ids: string[]) {
  return walk(ids, g.dependents);
}

export function ancestors(g: Graph, ids: string[]) {
  return walk(ids, g.premises);
}

// Anchors: distinctive tokens that tie a conclusion to the fact it came from.
const ANCHOR_PATTERNS: RegExp[] = [
  // money
  /(?:[$₹€£]|\brs\.?|\binr|\busd)\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:k|m|bn|million|billion|crore|lakh|cr)\b)?/gi,
  // numbers with units or percent
  /\b\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b|ms\b|sec\b|seconds?\b|minutes?\b|hours?\b|days?\b|weeks?\b|months?\b|years?\b|kb\b|mb\b|gb\b|tb\b|x\b)/gi,
  // legal and document references
  /\b(?:section|sec\.|§|article|art\.|clause|rule|regulation|schedule)\s?\d+[a-z]?(?:\(\d+[a-z]?\))*/gi,
  // code identifiers: camelCase, snake_case, dotted paths
  /\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+\b/g,
  /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/gi,
  /\b[a-z_][\w]*(?:\.[a-z_][\w]*)+\b/gi,
  // quoted terms
  /["“`]([^"”`\n]{3,60})["”`]/g,
  // bare numbers of three or more digits that are not years
  /\b(?!(?:19|20)\d{2}\b)\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b(?!(?:19|20)\d{2}\b)\d{3,}(?:\.\d+)?\b/g,
];

export function anchorsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const re of ANCHOR_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const raw = (m[1] ?? m[0]).toLowerCase().replace(/[\s,]/g, "");
      if (raw.length >= 3) out.add(raw);
    }
  }
  return out;
}

const squash = (t: string) => t.toLowerCase().replace(/[\s,]/g, "");

// Words too common to tie a line to a fact.
const STOP = new Set(("the a an and or of to in on for with by at from as is are was were be been it its this that these those our we you they " +
  "if then than when where which who what how not no yes all any each per can may must will should would could has have had do does " +
  "into over under up down out about after before also only just more most less very new old use used using via see set").split(" "));
const MONTHS = "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec";

/** Values an entry states that the anchor patterns miss: names, versions, dates, weekdays. */
function valueTokens(statement: string): string[] {
  const out = new Set<string>();
  // names: runs of capitalised words (people, vendors, products), minus a leading sentence word like "The"
  for (const m of statement.matchAll(/\b[A-Z][\w&'-]*(?:\s+[A-Z][\w&'-]*)*/g)) {
    const ws = m[0].split(/\s+/);
    while (ws.length && STOP.has(ws[0].toLowerCase())) ws.shift();
    const name = ws.join(" ");
    if (ws.length >= 2 || (name.length >= 4 && !STOP.has(name.toLowerCase()))) out.add(name.toLowerCase());
  }
  // versions and version constraints: >=20, ^4.2.1, ~1.2, v3.2.0, 3.2
  for (const m of statement.matchAll(/[<>=^~]=?\s?v?\d+(?:\.\d+){0,2}|\bv?\d+\.\d+(?:\.\d+)?\b/g)) out.add(m[0].toLowerCase().replace(/\s/g, ""));
  // hyphenated identifiers: ledger-api, eu-west-1
  for (const m of statement.matchAll(/\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g)) if (m[0].length >= 5) out.add(m[0]);
  // dates and weekdays
  const dates = new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTHS})\\b|\\b(?:${MONTHS})\\s+\\d{1,2}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b`, "gi");
  for (const m of statement.matchAll(dates)) out.add(m[0].toLowerCase());
  return [...out];
}

const contentWords = (t: string) => new Set((t.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []).filter(w => !STOP.has(w)));

function lineHas(line: string, token: string): boolean {
  if (/\s/.test(token)) return squash(line).includes(squash(token));
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`, "i").test(line.replace(/\s+/g, ""));
}

/**
 * The lines of a source that an entry rests on, as they read now. Three ways in, in order:
 * lines carrying the entry's anchors (money, units, sections, identifiers, quoted terms);
 * lines carrying its other values (names, versions, dates); and lines it paraphrases
 * (most of the line's words appear in the entry). A token found on more than three lines is too common to pin.
 */
export function pinLines(content: string, statement: string, quoted?: string, max = 8): string[] {
  const lines = content.split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).filter(l => l.length >= 3 && l.length <= MAX_LINE);
  if (!lines.length) return [];
  const out: string[] = [];
  const take = (hits: string[]) => { if (hits.length && hits.length <= 3) for (const h of hits) if (!out.includes(h)) out.push(h); };
  // A quoted line that shows the value is where the fact comes from. "30 days" in another clause is a
  // coincidence, unless that line says the same thing, which the wording check below picks up.
  const quote = quoted ? norm(quoted) : "";
  const source = quote ? lines.filter(l => norm(l).includes(quote)) : [];
  const pin = (has: (l: string) => boolean) => { const own = source.filter(has); take(own.length ? own : lines.filter(has)); };
  for (const a of anchorsOf(statement)) { pin(l => squash(l).includes(a)); if (out.length >= max) return out.slice(0, max); }
  for (const v of valueTokens(statement)) { pin(l => lineHas(l, v)); if (out.length >= max) return out.slice(0, max); }
  const said = contentWords(statement);
  for (const l of lines) {
    if (out.includes(l)) continue;
    const ws = contentWords(l);
    let shared = 0;
    for (const w of ws) if (said.has(w)) shared++;
    if (shared >= 3 && shared / ws.size >= 0.5) out.push(l);
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}

const URL_RE = /\bhttps?:\/\/[^\s)"'`<>\]]+/gi;

/**
 * The values an entry states that a source would have to show: numbers, money, units, sections,
 * versions, dates. URLs and file names are left out, since a note that only points elsewhere names them too.
 */
export function statedValues(statement: string): string[] {
  const bare = statement.replace(URL_RE, " ").replace(FILE_REF, " ");
  const out = new Set<string>();
  for (const a of anchorsOf(bare)) if (/\d/.test(a)) out.add(a);
  for (const v of valueTokens(bare)) if (/\d/.test(v) || /day$/.test(v)) out.add(v);
  for (const m of bare.matchAll(/(?<![\w.,])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\w.,]*\d)/g)) out.add(m[0].replace(/,/g, ""));
  return [...out];
}

/** Of the values an entry states, those a source shows. */
export function valuesShown(content: string, statement: string): { stated: string[]; shown: string[] } {
  const stated = statedValues(statement);
  const flat = content.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");
  const squashed = squash(flat);
  const shown = stated.filter(v => /^\d+(?:\.\d+)?$/.test(v)
    ? new RegExp(`(?<![\\d.])${v.replace(".", "\\.")}(?![\\d]|\\.\\d)`).test(flat)
    : /\s/.test(v) ? squashed.includes(squash(v)) : squashed.includes(v) || lineHas(flat, v));
  return { stated, shown };
}

/** Where a pointer note sends the reader: the URLs and files it names. */
function pointsTo(...texts: string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    for (const m of t.matchAll(URL_RE)) out.add(m[0].replace(/[.,;:]+$/, ""));
    for (const f of namedFiles(t)) out.add(f);
  }
  return [...out].slice(0, 4);
}

// ── Files an entry names ──────────────────────────────────────────────

const FILE_REF = /(?:^|[\s(`'"“])((?:[\w.-]+\/)*(?:\.env(?:\.[\w-]+)?|[\w.-]*[\w-]\.(?:json|ya?ml|toml|ini|env|cfg|conf|md|txt|csv|tsv|xml|html?|js|mjs|cjs|ts|py|rb|go|rs|properties|lock|gradle|docx)))(?=$|[\s)`'"”,.:;])/gim;
const SKIP_DIRS = new Set(["node_modules", ".git", ".blackboard", ".tmp", "dist", "build", ".venv", "venv", "__pycache__"]);

async function projectFiles(limit = 5000): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8 || out.length >= limit) return;
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (out.length >= limit) return;
      if (it.isDirectory()) { if (!SKIP_DIRS.has(it.name)) await walk(join(dir, it.name), depth + 1); }
      else if (it.isFile()) out.push(relative(PROJECT_DIR, join(dir, it.name)));
    }
  };
  await walk(PROJECT_DIR, 0);
  return out;
}

/** File paths an entry mentions, e.g. "package.json" or "service/config.yaml". */
export function namedFiles(text: string): string[] {
  const out = new Set<string>();
  FILE_REF.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_REF.exec(text)) !== null) out.add(m[1].replace(/^\.\//, ""));
  return [...out];
}

/**
 * Watch the project files an entry names, not only the one its witness points at.
 * A named file is watched when it resolves inside the project and holds lines the entry rests on;
 * when several files match the name, only those holding such lines count, and only if that leaves one.
 * An entry with no witness gets a file witness on the first such file.
 */
export async function watchNamedFiles(entry: Entry): Promise<string[]> {
  const statement = `${entry.label} ${entry.content} ${entry.source?.evidence ?? ""}`;
  const refs = namedFiles(statement);
  if (!refs.length) return [];
  const files = await projectFiles();
  const tokens = [...anchorsOf(statement), ...valueTokens(statement)];
  const w = entry.witness;
  const own = w?.kind === "file" ? relative(PROJECT_DIR, resolve(PROJECT_DIR, w.target)) : undefined;
  const home = own !== undefined ? dirname(own) : undefined;
  const have = new Set([own ?? "", ...(w?.also ?? []).map(a => a.target)]);
  const watched: string[] = [];
  for (const ref of refs) {
    const cands = files.filter(f => f === ref || f.endsWith("/" + ref) || (!ref.includes("/") && basename(f) === ref));
    const pinned: Array<{ target: string; pins: string[]; score: number }> = [];
    for (const f of cands.slice(0, 20)) {
      let text: string;
      try { text = await readText(join(PROJECT_DIR, f)); } catch { continue; }
      if (text.length > 512 * 1024) continue;
      const pins = pinLines(text, statement);
      if (!pins.length) continue;
      const { stated, shown } = valuesShown(text, statement);
      if (stated.length && !shown.length) continue; // a pointer to the values, not the values
      const flat = text.toLowerCase();
      const score = tokens.filter(t => (/\s/.test(t) ? squash(flat) : flat.replace(/\s+/g, "")).includes(/\s/.test(t) ? squash(t) : t)).length;
      pinned.push({ target: f, pins, score });
    }
    // Several files share the name: take the one beside the witness target, else the one holding clearly more of what the entry states.
    let pick = pinned.length === 1 ? pinned[0] : undefined;
    if (!pick && pinned.length > 1) {
      const near = home !== undefined ? pinned.filter(c => dirname(c.target) === home) : [];
      const ranked = [...pinned].sort((a, b) => b.score - a.score);
      pick = near.length === 1 ? near[0] : ranked[0].score > ranked[1].score ? ranked[0] : undefined;
    }
    if (!pick || have.has(pick.target)) continue;
    const p = { target: pick.target, pins: pick.pins };
    have.add(p.target);
    if (!entry.witness) {
      const at = nowIso();
      entry.witness = { kind: "file", target: p.target, expect: p.pins[0], pins: p.pins, state: "holds", attached_at: at, last_checked_at: at, checks: 1, detail: "watching the file this entry names" };
    } else {
      (entry.witness.also ??= []).push(p);
    }
    watched.push(p.target);
  }
  return watched;
}

/**
 * Agents often register a file's text as a document and quote that. The registered copy never changes by
 * itself, so if the document is named after a project file that holds the quote, watch the file instead.
 */
export async function watchLiveFiles(bb: Blackboard, entries: Entry[]): Promise<void> {
  let files: string[] | undefined;
  for (const e of entries) {
    const w = e.witness;
    if (w?.kind !== "source" || !w.expect) continue;
    const doc = findDoc(bb, w.target);
    const refs = new Set(doc ? namedFiles(doc.name) : []);
    if (!doc || !refs.size) continue;
    files ??= await projectFiles();
    const holding: Array<{ target: string; text: string }> = [];
    for (const f of files.filter(f => [...refs].some(r => f === r || f.endsWith("/" + r))).slice(0, 20)) {
      try { const text = await readText(join(PROJECT_DIR, f)); if (norm(text).includes(norm(w.expect))) holding.push({ target: f, text }); } catch { /* unreadable: keep the copy */ }
    }
    if (holding.length !== 1) continue;
    const { target, text } = holding[0];
    if (e.value && !e.rule) {
      const probe = { ...e, value: { name: e.value.name, is: e.value.is } } as Entry;
      if (attachValue(probe, text)) continue;
      e.value = probe.value;
    }
    const pins = pinLines(text, `${e.label} ${e.content}`, w.expect);
    e.witness = { ...w, kind: "file", target, ...(pins.length ? { pins } : {}), detail: `watching ${target}, which ${doc.id} is a copy of` };
    if (e.witness.also) e.witness.also = e.witness.also.filter(a => a.target !== target);
  }
}

/** Numbers that are usually part of the arithmetic, not a term of the source. */
const PLAIN_NUMBERS = new Set([0, 1, 100, 12, 365]);

/**
 * A rule with a source's number typed into it ("term_end - 60") would never notice the 60 change.
 * When exactly one fact it rests on quotes that number, name the value there and use the name.
 */
export async function linkTypedNumbers(bb: Blackboard, entries: Entry[]): Promise<Array<{ rule: string; fact: string; name: string; is: number }>> {
  const linked: Array<{ rule: string; fact: string; name: string; is: number }> = [];
  for (const e of entries) {
    if (!e.rule) continue;
    const premises = new Set([...(e.derived_from ?? []), ...(e.inferred_from ?? [])]);
    for (const m of [...e.rule.expr.matchAll(/(?<![\w."'])\d+(?:\.\d+)?(?![\w."'])/g)]) {
      const n = Number(m[0]);
      if (PLAIN_NUMBERS.has(n) || [...e.rule.expr.matchAll(new RegExp(`(?<![\\w.])${m[0].replace(".", "\\.")}(?![\\w.])`, "g"))].length !== 1) continue;
      const facts = bb.entries.filter(f => premises.has(f.id) && !f.rule && f.witness?.expect && LIVE.has(f.status)
        && (f.value ? f.value.is === n : statesValue(f.witness.expect, n)));
      if (facts.length !== 1) continue;
      const f = facts[0];
      let name = f.value?.name;
      if (!name) {
        const got = await fetchContent(bb, f.witness!, 5000);
        if (got.content === undefined) continue;
        name = `${/days?/i.test(f.witness!.expect!) ? "days" : "value"}_${f.id}`;
        f.value = { name, is: n };
        if (attachValue(f, got.content)) { delete f.value; continue; }
      }
      const before = { expr: e.rule.expr, derived: e.derived_from };
      e.rule.expr = e.rule.expr.replace(new RegExp(`(?<![\\w.])${m[0].replace(".", "\\.")}(?![\\w.])`), name);
      try {
        if (evaluate(e.rule.expr, { ...boardValues(bb).env, ...(e.rule.given ?? {}) }) !== e.rule.is) throw new Error("different result");
        e.derived_from = [...new Set([...(e.derived_from ?? []), f.id])];
        linked.push({ rule: e.id, fact: f.id, name, is: n });
      } catch { e.rule.expr = before.expr; }
    }
  }
  return linked;
}

const ENTRY_ID = /\be(\d+)\b/g;

/**
 * Work out which earlier entries a new entry probably rests on:
 * entries it mentions by ID, and earlier facts it shares a distinctive anchor with.
 */
export function inferPremises(bb: Blackboard, entry: Entry, maxPremises = 8): string[] {
  const ids = new Set(bb.entries.map(e => e.id));
  const stated = new Set([...(entry.derived_from ?? []), ...bb.entries.filter(x => x.supports_entries.includes(entry.id)).map(x => x.id)]);
  const found = new Map<string, number>();

  const text = `${entry.label} ${entry.content}`;
  ENTRY_ID.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ENTRY_ID.exec(text)) !== null) {
    const id = `e${m[1]}`;
    if (id !== entry.id && ids.has(id) && !stated.has(id)) found.set(id, 100);
  }

  // Only conclusions inherit risk through anchors; two observations sharing a number are just two observations.
  if (entry.type === "analysis" || entry.type === "calculation" || entry.type === "strategy") {
    const mine = anchorsOf(text);
    if (mine.size) {
      const others = bb.entries.filter(e => e.id !== entry.id && e.status !== "retracted");
      const anchorSets = new Map(others.map(e => [e.id, anchorsOf(`${e.label} ${e.content} ${e.source?.evidence ?? ""}`)]));
      // Document frequency: an anchor most entries share says nothing.
      const df = new Map<string, number>();
      for (const set of anchorSets.values()) for (const a of set) if (mine.has(a)) df.set(a, (df.get(a) ?? 0) + 1);
      const limit = Math.max(3, Math.ceil(bb.entries.length * 0.1));
      for (const e of others) {
        if (stated.has(e.id)) continue;
        let score = 0;
        for (const a of anchorSets.get(e.id)!) {
          const n = df.get(a);
          if (n !== undefined && n <= limit) score += 1 / n;
        }
        if (score > 0) {
          if (e.type === "observation" || e.type === "calculation") score += 0.5;
          found.set(e.id, Math.max(found.get(e.id) ?? 0, score));
        }
      }
    }
  }

  return [...found.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxPremises).map(([id]) => id);
}

// ── Witnesses ─────────────────────────────────────────────────────────

export interface WitnessSpec {
  kind: WitnessKind;
  target?: string;
  expect?: string;
}

export interface CheckResult {
  state: WitnessState;
  detail: string;
  content?: string;
}

function findDoc(bb: Blackboard, ref: string) {
  return bb.documents.find(d => d.id === ref) ?? bb.documents.find(d => d.name === ref);
}

function insideProject(target: string): string | null {
  const abs = resolve(PROJECT_DIR, target);
  const rel = relative(PROJECT_DIR, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return abs;
}

async function fetchContent(bb: Blackboard, w: Pick<Witness, "kind" | "target">, timeoutMs: number): Promise<CheckResult> {
  if (w.kind === "source") {
    const doc = findDoc(bb, w.target);
    if (!doc) return { state: "unreachable", detail: `document ${w.target} is not registered` };
    return { state: "holds", detail: "", content: doc.text };
  }
  if (w.kind === "file") {
    const abs = insideProject(w.target);
    if (!abs) return { state: "unreachable", detail: `${w.target} is outside the project` };
    try {
      return { state: "holds", detail: "", content: await readText(abs) };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { state: "broken", detail: `${w.target} no longer exists` };
      return { state: "unreachable", detail: `could not read ${w.target}: ${code ?? e}` };
    }
  }
  // url
  let url: URL;
  try { url = new URL(w.target); } catch { return { state: "unreachable", detail: `invalid URL ${w.target}` }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { state: "unreachable", detail: "only http(s) URLs can be witnesses" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "user-agent": "blackboard-mcp-live-witness" } });
    if (res.status === 404 || res.status === 410) return { state: "broken", detail: `${w.target} is gone (HTTP ${res.status})` };
    if (!res.ok) return { state: "unreachable", detail: `HTTP ${res.status} from ${w.target}` };
    const body = await res.text();
    const type = res.headers.get("content-type") ?? "";
    return { state: "holds", detail: "", content: /html|xml/i.test(type) || /^\s*</.test(body) ? htmlToText(body) : body };
  } catch (e) {
    return { state: "unreachable", detail: ctrl.signal.aborted ? `timed out after ${timeoutMs} ms` : `could not fetch ${w.target}: ${(e as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkWitness(bb: Blackboard, w: Witness, timeoutMs = 5000): Promise<CheckResult> {
  const got = await fetchContent(bb, w, timeoutMs);
  if (got.content === undefined) return got;
  const text = norm(got.content);
  if (w.expect && !stillThere(text, w.expect)) {
    return { state: "broken", detail: `"${truncate(w.expect, 80)}" is no longer in ${w.target}`, content: got.content };
  }
  const lost = (w.pins ?? []).find(p => !stillThere(text, p));
  if (lost !== undefined) {
    return { state: "broken", detail: `the line "${truncate(lost, 80)}" in ${w.target}, which this fact rests on, has changed`, content: got.content };
  }
  for (const a of w.also ?? []) {
    const abs = insideProject(a.target);
    if (!abs) continue;
    let other: string;
    try { other = norm(await readText(abs)); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "broken", detail: `${a.target}, which this entry names, no longer exists`, content: got.content };
      continue;
    }
    const gone = a.pins.find(p => !stillThere(other, p));
    if (gone !== undefined) return { state: "broken", detail: `the line "${truncate(gone, 80)}" in ${a.target}, which this entry names, has changed`, content: got.content };
  }
  if (w.expect) return { state: "holds", detail: w.pins?.length ? `expected text and ${w.pins.length} pinned line(s) still present` : "expected text still present", content: got.content };
  if (w.fingerprint) {
    return sha256(got.content) === w.fingerprint
      ? { state: "holds", detail: "content unchanged", content: got.content }
      : { state: "broken", detail: `${w.target} changed since the witness was attached`, content: got.content };
  }
  return { state: "holds", detail: "baseline recorded", content: got.content };
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** Attach a source witness automatically when the entry quotes a registered document verbatim. */
export function autoSourceWitness(bb: Blackboard, entry: Entry): void {
  if (entry.witness || !entry.source) return;
  const evidence = entry.source.evidence?.trim() ?? "";
  if (evidence.length < 8) return;
  const doc = findDoc(bb, entry.source.document);
  if (!doc || !norm(doc.text).includes(norm(evidence))) return;
  const at = nowIso();
  const pins = pinLines(doc.text, `${entry.label} ${entry.content}`, evidence);
  entry.witness = { kind: "source", target: doc.id, expect: evidence, ...(pins.length ? { pins } : {}), state: "holds", attached_at: at, last_checked_at: at, checks: 1 };
  if (entry.value && !entry.rule) attachValue(entry, doc.text);
}

/**
 * Build a witness from an agent's spec and take its first reading.
 * Returns an error instead of attaching a witness that does not hold right now.
 */
export async function makeWitness(bb: Blackboard, entry: Entry, spec: WitnessSpec, timeoutMs = 5000): Promise<{ witness?: Witness; error?: string; content?: string }> {
  const kind = spec.kind;
  let target = spec.target?.trim() ?? "";
  let expect = spec.expect?.trim() || undefined;
  if (kind === "source") {
    target ||= entry.source?.document ?? "";
    expect ??= entry.source?.evidence?.trim() || undefined;
    const doc = findDoc(bb, target);
    if (doc) target = doc.id;
  }
  if (!target) return { error: `${kind} witness needs a target` };
  const at = nowIso();
  const w: Witness = { kind, target, expect, state: "unchecked", attached_at: at, checks: 0 };
  const r = await checkWitness(bb, w, timeoutMs);
  if (r.state === "broken") return { error: `witness does not hold now: ${r.detail}. Check the expect text.` };
  if (r.state === "unreachable") return { error: `witness could not be checked: ${r.detail}` };
  if (r.content !== undefined) {
    // A witness has to hold the values the entry states. A note that only says where they live cannot notice them change.
    const statement = `${entry.label} ${entry.content}`;
    const { stated, shown } = valuesShown(r.content, statement);
    if (stated.length && !shown.length) {
      const there = pointsTo(r.content, statement).filter(p => p !== target);
      return { error: `${target} holds none of the values this entry states (${stated.slice(0, 4).join(", ")}), so it cannot notice them change. ` +
        (there.length ? `Witness where they are published instead: ${there.join(", ")}.` : "Witness the page or file that shows them.") };
    }
  }
  if (!expect && r.content !== undefined) w.fingerprint = sha256(r.content);
  if (r.content !== undefined) {
    const pins = pinLines(r.content, `${entry.label} ${entry.content}`, expect);
    if (pins.length) w.pins = pins;
  }
  w.state = "holds";
  w.last_checked_at = at;
  w.checks = 1;
  if (kind === "url") pageCheckedAt.set(target, Date.parse(at));
  w.detail = r.detail;
  return { witness: w, content: r.content };
}

// ── Ripple ────────────────────────────────────────────────────────────

export interface RippleResult {
  root: string;
  at_risk: string[];
  signal?: Signal;
}

/**
 * Something stopped being true. Put every live entry that rests on it at risk,
 * and open (or update) one reverification signal for it.
 */
export function ripple(bb: Blackboard, rootId: string, reason: string, exclude: Set<string> = new Set()): RippleResult {
  const g = buildGraph(bb);
  const byId = new Map(bb.entries.map(e => [e.id, e]));
  const at = nowIso();
  const hit: string[] = [];
  for (const [id, info] of descendants(g, [rootId])) {
    if (exclude.has(id)) continue;
    const e = byId.get(id);
    if (!e) continue;
    if (LIVE.has(e.status)) {
      e.prior_status = e.status;
      e.status = "at_risk";
      e.risk = { lost: [rootId], reason, at, probable: info.inferred };
      hit.push(id);
    } else if (e.status === "at_risk" && e.risk) {
      if (!e.risk.lost.includes(rootId)) e.risk.lost.push(rootId);
      e.risk.probable = e.risk.probable && info.inferred;
      hit.push(id);
    }
  }

  const root = byId.get(rootId);
  const rootCited = root ? root.confidence >= 0.6 : false;
  const anyCited = hit.some(id => {
    const e = byId.get(id)!;
    return (e.prior_status === "active" || e.prior_status === undefined) && e.confidence >= 0.6 && e.type !== "gap";
  });
  // Nothing rests on it: only a cited fact that silently stopped holding deserves a signal.
  if (!hit.length && !(rootCited && root?.status === "stale")) return { root: rootId, at_risk: hit };

  const name = root ? (root.label || truncate(root.content, 60)) : rootId;
  const content = hit.length
    ? `Re-verify ${rootId} "${name}": ${reason}. ${hit.length} entr${hit.length === 1 ? "y rests" : "ies rest"} on it: ${hit.join(", ")}.`
    : `Re-verify ${rootId} "${name}": ${reason}.`;
  let sig = bb.signals.find(s => s.type === "reverification" && s.origin_entry === rootId && s.status === "open");
  if (sig) {
    sig.content = content;
    if (anyCited) sig.priority = "critical";
  } else {
    sig = {
      id: genSignalId(),
      type: "reverification",
      content,
      origin_entry: rootId,
      priority: anyCited ? "critical" : "high",
      status: "open",
      addressed_by: null,
      iteration_created: bb.iteration,
    };
    bb.signals.push(sig);
  }
  return { root: rootId, at_risk: hit, signal: sig };
}

/** Mark an entry stale because its witness broke, and ripple. */
export function markStale(bb: Blackboard, entry: Entry, detail: string): RippleResult {
  if (entry.status !== "stale") {
    entry.prior_status = entry.status === "at_risk" ? entry.prior_status : entry.status;
    entry.status = "stale";
  }
  if (entry.witness) {
    entry.witness.state = "broken";
    entry.witness.detail = detail;
  }
  return ripple(bb, entry.id, `no longer holds (${detail})`);
}

/** A stale entry holds again. It goes back to at_risk if something it rests on is still lost. */
function unstale(e: Entry): void {
  if (e.risk?.lost.length) {
    e.status = "at_risk";
  } else {
    e.status = e.prior_status ?? "active";
    delete e.prior_status;
    delete e.risk;
  }
}

/** A lost fact is back or has been dealt with: release entries that only rested on it. */
export function release(bb: Blackboard, rootId: string): string[] {
  const freed: string[] = [];
  for (const e of bb.entries) {
    if (e.status !== "at_risk" || !e.risk) continue;
    e.risk.lost = e.risk.lost.filter(x => x !== rootId);
    if (!e.risk.lost.length) {
      e.status = e.prior_status ?? "active";
      delete e.prior_status;
      delete e.risk;
      freed.push(e.id);
    }
  }
  return freed;
}

/** Close reverification signals whose fact and blast radius have been dealt with. */
export function settleSignals(bb: Blackboard, by: string): Signal[] {
  const closed: Signal[] = [];
  for (const s of bb.signals) {
    if (s.type !== "reverification" || s.status !== "open") continue;
    const root = bb.entries.find(e => e.id === s.origin_entry);
    const rootSettled = !root || root.status !== "stale";
    const stillAtRisk = bb.entries.some(e => e.status === "at_risk" && e.risk?.lost.includes(s.origin_entry));
    if (rootSettled && !stillAtRisk) {
      s.status = "addressed";
      s.addressed_by = by;
      closed.push(s);
    }
  }
  return closed;
}

// ── Verify ────────────────────────────────────────────────────────────

export interface VerifyOptions {
  scope?: "answer" | "all" | string[];
  maxAgeSeconds?: number;
  timeoutMs?: number;
  concurrency?: number;
  /** For a list of entry IDs: also check what they rest on (default true) */
  withAncestors?: boolean;
}

export interface VerifyReport {
  scope: string;
  witnesses_on_board: number;
  in_scope: number;
  checked: number;
  cached: number;
  holds: string[];
  broken: Array<{ entry: string; detail: string; at_risk: string[]; signal?: string }>;
  unreachable: Array<{ entry: string; detail: string }>;
  restored: Array<{ entry: string; released: string[] }>;
  /** Facts whose value changed at a source line that is still there: revised in place, with what that recomputed */
  revised: Array<{ entry: string; name: string; from: unknown; to: unknown; detail: string; recomputed: Array<{ entry: string; from: unknown; to: unknown }>; still_hold: string[]; at_risk: string[]; signal?: string }>;
  closed_signals: string[];
}

/** The entries an answer would cite, plus everything they rest on. */
/** When each page was last fetched by this process. Deliberately not persisted. */
const pageCheckedAt = new Map<string, number>();

export function answerFootprint(bb: Blackboard, g: Graph = buildGraph(bb)): Set<string> {
  const cited = bb.entries.filter(isCited).map(e => e.id);
  return new Set([...cited, ...ancestors(g, cited).keys()]);
}

/**
 * A fact's source changed, but the line that states its value is still there with a new value.
 * Revise the fact, re-run the rules that use it, and put at risk only what the change reaches:
 * a conclusion whose rule gives the same answer shields everything resting on it.
 * Returns false (so the caller marks the fact stale) when the change is more than the value.
 */
function reviseInPlace(bb: Blackboard, e: Entry, content: string, detail: string, report: VerifyReport): boolean {
  const w = e.witness!;
  const v = e.value!;
  const oldLine = v.line;
  const text = norm(content);
  // Any other line the fact rests on that changed means more than the value moved.
  // Unless the only change to that line is a value another fact tracks.
  const lost = (w.pins ?? []).filter(p => p !== oldLine && !stillThere(text, p));
  if (lost.length) {
    const moved = linesMoved(bb, e, content);
    if (!lost.every(p => moved.some(m => m.from === p))) return false;
  }
  const rev = reviseValue(e, content, detail, valuesOnLine(bb, e));
  if (!rev) return false;
  if (w.expect && !text.includes(norm(w.expect))) w.expect = v.line;
  w.pins = pinLines(content, `${e.label} ${e.content}`, w.expect);
  w.state = "holds";
  const where = w.kind === "source" ? findDoc(bb, w.target)?.name ?? w.target : w.target;
  const reason = `${rev.name} changed from ${formatValue(rev.from)} to ${formatValue(rev.to)} in ${where}`;
  w.detail = reason;
  e.revisions![e.revisions!.length - 1].reason = reason;

  const g = buildGraph(bb);
  const dependentsOf = (id: string) => [...(g.dependents.get(id)?.keys() ?? [])];
  const rc = recompute(bb, [e.id], dependentsOf, reason);
  const rules = new Set(bb.entries.filter(x => x.rule).map(x => x.id));
  const atRisk: string[] = [];
  let signal: string | undefined;
  for (const root of [e.id, ...rc.changed.map(c => c.entry)]) {
    // What this change reaches without passing through a rule (rules were re-run instead).
    const reach = new Set<string>();
    const queue = [root];
    while (queue.length) {
      for (const d of dependentsOf(queue.shift()!)) {
        if (rules.has(d) || reach.has(d) || d === e.id) continue;
        reach.add(d);
        queue.push(d);
      }
    }
    if (!reach.size) continue;
    const exclude = new Set([...descendants(g, [root]).keys()].filter(id => !reach.has(id)));
    const rr = ripple(bb, root, reason, exclude);
    atRisk.push(...rr.at_risk.filter(x => !atRisk.includes(x)));
    signal ??= rr.signal?.id;
  }
  report.revised.push({ entry: e.id, name: rev.name, from: rev.from, to: rev.to, detail: reason, recomputed: rc.changed, still_hold: rc.held, at_risk: atRisk, signal });
  return true;
}

/**
 * A fact's line changed, but only in a value that another fact tracks: "ends on 30 June 2027 unless
 * 60 days' notice is given" when 60 becomes 90. If this fact doesn't state that value, it still
 * holds: re-pin it to the line as it reads now. Returns the names of the values that moved.
 */
function lineMovedAroundIt(bb: Blackboard, e: Entry, content: string): string[] | undefined {
  const w = e.witness!;
  if (w.also?.length) return;
  const text = norm(content);
  const gone = [...(w.pins ?? []), ...(w.expect ? [w.expect] : [])].filter(p => !stillThere(text, p));
  if (!gone.length) return;
  const said = `${e.label} ${e.content}`;
  const moved = linesMoved(bb, e, content).filter(m => replaceValue(said, m.was, m.now) === said);
  const names = new Set<string>();
  for (const p of gone) {
    const m = moved.find(x => norm(x.from).includes(norm(p)));
    if (!m) return;
    names.add(m.name);
  }
  const follow = (p: string) => (stillThere(text, p) ? p : moved.find(x => norm(x.from).includes(norm(p)))!.to);
  w.pins = [...new Set((w.pins ?? []).map(follow))];
  if (w.expect) w.expect = follow(w.expect);
  if (e.value?.pattern) attachValue(e, content);
  return [...names];
}

/**
 * A conclusion with a rule quoted a source line that has since changed. If every line it lost is
 * a line one of its inputs was revised from (the input followed its source to the new line), and
 * the rule's stored result matches what its current inputs give, the conclusion has already been
 * worked out again: re-pin its witness to the new lines instead of marking it stale.
 * Returns the names of the inputs it followed, or undefined if the change is not explained.
 */
async function followsInputs(bb: Blackboard, e: Entry, content: string): Promise<string[] | undefined> {
  const rule = e.rule, w = e.witness!;
  if (!rule) return;
  const { env, owner } = boardValues(bb);
  let now: unknown;
  try { now = evaluate(rule.expr, { ...env, ...(rule.given ?? {}) }); } catch { return; }
  if (rule.is === undefined || String(now) !== String(rule.is)) return;
  const byId = new Map(bb.entries.map(x => [x.id, x]));
  const inputs = namesIn(rule.expr).filter(n => !(n in (rule.given ?? {})));
  const moved: Array<{ from: string; to: string; name: string }> = [];
  for (const n of inputs) {
    const o = byId.get(owner.get(n) ?? "");
    if (!o || o.status === "stale" || !o.value?.line) continue;
    for (const r of o.revisions ?? []) if (r.line_before && r.line_after) moved.push({ from: norm(r.line_before), to: o.value.line, name: n });
  }
  // Every place the witness pins lines: its own target, and any project file the entry names.
  const places: Array<{ text: string; pins: string[]; set: (p: string[]) => void }> = [
    { text: norm(content), pins: [...(w.pins ?? []), ...(w.expect ? [w.expect] : [])], set: p => { w.pins = p.slice(0, (w.pins ?? []).length); if (w.expect) w.expect = p[p.length - 1]; } },
  ];
  for (const a of w.also ?? []) {
    const abs = insideProject(a.target);
    if (!abs) return;
    try { places.push({ text: norm(await readText(abs)), pins: [...a.pins], set: p => { a.pins = p; } }); } catch { return; }
  }
  const followed = new Set<string>();
  const plans: Array<() => void> = [];
  let lostAny = false;
  for (const pl of places) {
    const next: string[] = [];
    for (const pin of pl.pins) {
      if (stillThere(pl.text, pin)) { next.push(pin); continue; }
      lostAny = true;
      const m = moved.find(mv => norm(pin).includes(mv.from) || mv.from.includes(norm(pin)));
      if (!m || !pl.text.includes(norm(m.to))) return;
      followed.add(m.name);
      next.push(m.to);
    }
    plans.push(() => pl.set(next));
  }
  if (!lostAny) return;
  for (const run of plans) run();
  return [...followed];
}

export async function verify(bb: Blackboard, opts: VerifyOptions = {}): Promise<VerifyReport> {
  const scope = opts.scope ?? "answer";
  const maxAge = (opts.maxAgeSeconds ?? 0) * 1000;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const g = buildGraph(bb);
  const witnessed = bb.entries.filter(e => e.witness && e.status !== "retracted" && e.status !== "superseded");

  let wanted: Set<string>;
  if (scope === "all") wanted = new Set(witnessed.map(e => e.id));
  else if (scope === "answer") wanted = answerFootprint(bb, g);
  else wanted = new Set(opts.withAncestors === false ? scope : [...scope, ...ancestors(g, scope).keys()]);

  const inScope = witnessed.filter(e => wanted.has(e.id));
  const now = Date.now();
  const due = inScope.filter(e => {
    const w = e.witness!;
    if (e.status === "stale" || w.state !== "holds" || !w.last_checked_at) return true;
    // Files and registered documents are local and cheap: always re-check. Only web pages are cached,
    // and only within this server process: a new session never trusts an earlier session's reading.
    if (w.kind !== "url" || w.also?.length) return true;
    const seen = pageCheckedAt.get(w.target);
    return seen === undefined || now - seen >= maxAge;
  });

  const report: VerifyReport = {
    scope: Array.isArray(scope) ? scope.join(",") : scope,
    witnesses_on_board: witnessed.length,
    in_scope: inScope.length,
    checked: due.length,
    cached: inScope.length - due.length,
    holds: [], broken: [], unreachable: [], restored: [], revised: [], closed_signals: [],
  };

  const results = new Map<string, CheckResult>();
  const limit = Math.max(1, opts.concurrency ?? 8);
  for (let i = 0; i < due.length; i += limit) {
    const batch = due.slice(i, i + limit);
    const rs = await Promise.all(batch.map(e => checkWitness(bb, e.witness!, timeoutMs)));
    batch.forEach((e, k) => results.set(e.id, rs[k]));
  }

  const at = nowIso();
  const ordered = [...due.filter(e => !e.rule), ...due.filter(e => e.rule)];
  for (const e of ordered) {
    let names: string[] | undefined;
    const r = results.get(e.id)!;
    const w = e.witness!;
    if (w.kind === "url" && r.state !== "unreachable") pageCheckedAt.set(w.target, Date.parse(at));
    w.checks++;
    w.last_checked_at = at;
    if (r.state === "holds") {
      w.state = "holds";
      w.detail = r.detail;
      report.holds.push(e.id);
      if (e.status === "stale") {
        unstale(e);
        report.restored.push({ entry: e.id, released: release(bb, e.id) });
      }
    } else if (r.state === "broken" && e.value?.pattern && !e.rule && r.content !== undefined && reviseInPlace(bb, e, r.content, r.detail, report)) {
      if (e.status === "stale") { unstale(e); release(bb, e.id); }
    } else if (r.state === "broken" && !e.rule && r.content !== undefined && (names = lineMovedAroundIt(bb, e, r.content))) {
      w.state = "holds";
      w.detail = `source line changed only in ${names.join(", ")}, which this entry doesn't state`;
      report.holds.push(e.id);
      if (e.status === "stale") {
        unstale(e);
        report.restored.push({ entry: e.id, released: release(bb, e.id) });
      }
    } else if (r.state === "broken" && e.rule && r.content !== undefined && (names = await followsInputs(bb, e, r.content))) {
      w.state = "holds";
      w.detail = `source line changed; the rule's input${names.length === 1 ? "" : "s"} ${names.join(", ")} followed it and the rule was worked out again`;
      report.holds.push(e.id);
      if (e.status === "stale") {
        unstale(e);
        report.restored.push({ entry: e.id, released: release(bb, e.id) });
      }
    } else if (r.state === "broken") {
      const already = e.status === "stale";
      const rr = markStale(bb, e, r.detail);
      report.broken.push({ entry: e.id, detail: r.detail, at_risk: rr.at_risk, signal: already ? undefined : rr.signal?.id });
    } else {
      // A failed check is not evidence that the fact changed.
      w.detail = r.detail;
      if (w.state === "holds") w.state = "unreachable";
      report.unreachable.push({ entry: e.id, detail: r.detail });
    }
  }
  report.closed_signals = settleSignals(bb, "live-witness").map(s => s.id);
  return report;
}

// ── Impact ────────────────────────────────────────────────────────────

export interface ImpactReport {
  entry: string;
  blast_radius: Array<{ id: string; label: string; type: string; status: string; depth: number; probable: boolean; cited: boolean }>;
  cited_conclusions_affected: string[];
  rests_on: Array<{ id: string; label: string; depth: number; probable: boolean; witness?: string }>;
}

/** Read-only: if this entry were false, what would break, and what does it rest on? */
export function impact(bb: Blackboard, entryId: string): ImpactReport {
  const g = buildGraph(bb);
  const byId = new Map(bb.entries.map(e => [e.id, e]));
  const down = [...descendants(g, [entryId])]
    .map(([id, i]) => ({ e: byId.get(id)!, i }))
    .filter(x => x.e && !DEAD.has(x.e.status))
    .sort((a, b) => a.i.depth - b.i.depth);
  const up = [...ancestors(g, [entryId])]
    .map(([id, i]) => ({ e: byId.get(id)!, i }))
    .filter(x => x.e)
    .sort((a, b) => a.i.depth - b.i.depth);
  return {
    entry: entryId,
    blast_radius: down.map(({ e, i }) => ({ id: e.id, label: e.label || truncate(e.content, 60), type: e.type, status: e.status, depth: i.depth, probable: i.inferred, cited: isCited(e) })),
    cited_conclusions_affected: down.filter(({ e }) => isCited(e) && e.type !== "observation").map(({ e }) => e.id),
    rests_on: up.map(({ e, i }) => ({ id: e.id, label: e.label || truncate(e.content, 60), depth: i.depth, probable: i.inferred, witness: e.witness ? `${e.witness.kind}:${e.witness.state}` : undefined })),
  };
}

// ── Reaffirm ──────────────────────────────────────────────────────────

export interface ReaffirmResult {
  restored: string[];
  retracted: string[];
  rippled: RippleResult[];
  released: string[];
  closed_signals: string[];
  skipped: Array<{ id: string; reason: string }>;
}

/**
 * The agent has re-checked entries by hand.
 * holds: an at_risk entry is restored; a stale entry is restored and its witness dropped
 *   (it no longer matches; attach a new one with bb_witness).
 * retract: the entry is retracted and its own dependents are put at risk.
 */
export function reaffirm(bb: Blackboard, ids: string[], verdict: "holds" | "retract", by: string): ReaffirmResult {
  const out: ReaffirmResult = { restored: [], retracted: [], rippled: [], released: [], closed_signals: [], skipped: [] };
  for (const id of ids) {
    const e = bb.entries.find(x => x.id === id);
    if (!e) { out.skipped.push({ id, reason: "not found" }); continue; }
    if (verdict === "holds") {
      if (e.status !== "at_risk" && e.status !== "stale") { out.skipped.push({ id, reason: `status is ${e.status}` }); continue; }
      if (e.status === "stale") {
        unstale(e);
        delete e.witness;
        out.released.push(...release(bb, e.id));
      } else {
        e.status = e.prior_status ?? "active";
        delete e.prior_status;
        delete e.risk;
      }
      out.restored.push(e.id);
    } else {
      if (e.status === "retracted") { out.skipped.push({ id, reason: "already retracted" }); continue; }
      const wasStale = e.status === "stale";
      e.status = "retracted";
      delete e.prior_status;
      delete e.risk;
      out.retracted.push(e.id);
      // Its dependents already know if it went stale; otherwise tell them now.
      if (!wasStale) out.rippled.push(ripple(bb, e.id, `retracted by ${by}`));
    }
  }
  out.closed_signals = settleSignals(bb, by).map(s => s.id);
  return out;
}
