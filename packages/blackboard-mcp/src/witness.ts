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
import { readFile } from "fs/promises";
import { resolve, relative, isAbsolute } from "path";
import type { Blackboard, Entry, Signal, Witness, WitnessKind, WitnessState } from "./types.js";
import { genSignalId, PROJECT_DIR } from "./store.js";

// ── Text helpers ──────────────────────────────────────────────────────

export function norm(t: string): string {
  return t.replace(/\s+/g, " ").trim().toLowerCase();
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
      return { state: "holds", detail: "", content: await readFile(abs, "utf-8") };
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
  if (w.expect) {
    return norm(got.content).includes(norm(w.expect))
      ? { state: "holds", detail: "expected text still present", content: got.content }
      : { state: "broken", detail: `"${truncate(w.expect, 80)}" is no longer in ${w.target}`, content: got.content };
  }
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
  entry.witness = { kind: "source", target: doc.id, expect: evidence, state: "holds", attached_at: at, last_checked_at: at, checks: 1 };
}

/**
 * Build a witness from an agent's spec and take its first reading.
 * Returns an error instead of attaching a witness that does not hold right now.
 */
export async function makeWitness(bb: Blackboard, entry: Entry, spec: WitnessSpec, timeoutMs = 5000): Promise<{ witness?: Witness; error?: string }> {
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
  if (!expect && r.content !== undefined) w.fingerprint = sha256(r.content);
  w.state = "holds";
  w.last_checked_at = at;
  w.checks = 1;
  w.detail = r.detail;
  return { witness: w };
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
  closed_signals: string[];
}

/** The entries an answer would cite, plus everything they rest on. */
export function answerFootprint(bb: Blackboard, g: Graph = buildGraph(bb)): Set<string> {
  const cited = bb.entries.filter(isCited).map(e => e.id);
  return new Set([...cited, ...ancestors(g, cited).keys()]);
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
    return now - Date.parse(w.last_checked_at) >= maxAge;
  });

  const report: VerifyReport = {
    scope: Array.isArray(scope) ? scope.join(",") : scope,
    witnesses_on_board: witnessed.length,
    in_scope: inScope.length,
    checked: due.length,
    cached: inScope.length - due.length,
    holds: [], broken: [], unreachable: [], restored: [], closed_signals: [],
  };

  const results = new Map<string, CheckResult>();
  const limit = Math.max(1, opts.concurrency ?? 8);
  for (let i = 0; i < due.length; i += limit) {
    const batch = due.slice(i, i + limit);
    const rs = await Promise.all(batch.map(e => checkWitness(bb, e.witness!, timeoutMs)));
    batch.forEach((e, k) => results.set(e.id, rs[k]));
  }

  const at = nowIso();
  for (const e of due) {
    const r = results.get(e.id)!;
    const w = e.witness!;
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
