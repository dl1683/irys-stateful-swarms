import type { Blackboard, Entry, Signal, EntrySource, BbSummary } from "./types.js";
import { genEntryId, genSignalId } from "./store.js";
import { inferPremises, autoSourceWitness, ripple, type RippleResult, type WitnessSpec } from "./witness.js";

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

export interface AddEntriesResult {
  newEntries: Entry[];
  newSignals: Signal[];
  /** Live Witness: agent-specified file/url witnesses still to be attached (they need I/O) */
  witnessSpecs: Array<{ entry: Entry; spec: WitnessSpec }>;
  ripples: RippleResult[];
}

export function addEntriesToBb(bb: Blackboard, rawEntries: unknown[], workerId: string): AddEntriesResult {
  const validTypes = new Set(["observation", "analysis", "calculation", "strategy", "gap"]);
  const newEntries: Entry[] = [];
  const newSignals: Signal[] = [];
  const witnessSpecs: Array<{ entry: Entry; spec: WitnessSpec }> = [];
  const ripples: RippleResult[] = [];
  const knownIds = new Set(bb.entries.map(e => e.id));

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
      observed_at: new Date().toISOString(),
    };
    const derived = strList(ed.derived_from).filter(id => knownIds.has(id));
    if (derived.length) entry.derived_from = derived;

    bb.entries.push(entry);
    newEntries.push(entry);
    knownIds.add(entry.id);

    // Live Witness: lineage the agent didn't write, and a witness for quoted evidence.
    const inferred = inferPremises(bb, entry);
    if (inferred.length) entry.inferred_from = inferred;
    autoSourceWitness(bb, entry);
    if (ed.witness && typeof ed.witness === "object") {
      const w = ed.witness as Record<string, unknown>;
      const kind = String(w.kind || "");
      if (kind === "source" || kind === "file" || kind === "url") {
        witnessSpecs.push({
          entry,
          spec: { kind, target: typeof w.target === "string" ? w.target : undefined, expect: typeof w.expect === "string" ? w.expect : undefined },
        });
      }
    }

    // Built on something that has already stopped holding? Then it starts at risk.
    const lost = new Set<string>();
    let probable = true;
    for (const [ids, inf] of [[entry.derived_from ?? [], false], [entry.inferred_from ?? [], true]] as const) {
      for (const pid of ids) {
        const p = bb.entries.find(e => e.id === pid);
        if (!p) continue;
        if (p.status === "stale" || p.status === "superseded" || p.status === "retracted") { lost.add(p.id); probable &&= inf; }
        else if (p.status === "at_risk" && p.risk) { p.risk.lost.forEach(x => lost.add(x)); probable &&= inf || !!p.risk.probable; }
      }
    }
    if (lost.size) {
      entry.prior_status = "active";
      entry.status = "at_risk";
      entry.risk = { lost: [...lost], reason: "built on a fact that no longer holds", at: entry.observed_at!, probable };
    }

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

    for (const sId of entry.addresses_signals) {
      const sig = bb.signals.find(s => s.id === sId);
      if (sig && sig.status === "open") {
        sig.status = "addressed";
        sig.addressed_by = entry.id;
      }
    }

    for (const sId of entry.supersedes_entries) {
      const target = bb.entries.find(e => e.id === sId);
      if (!target || target.status === "superseded") continue;
      const wasStale = target.status === "stale";
      target.status = "superseded";
      delete target.prior_status;
      delete target.risk;
      // Live Witness: whatever was built on the old version has to be re-checked against the new one.
      if (!wasStale) {
        const r = ripple(bb, sId, `superseded by ${entry.id}`, new Set([entry.id]));
        if (r.at_risk.length) ripples.push(r);
      }
    }

    for (const sId of entry.supports_entries) {
      const target = bb.entries.find(e => e.id === sId);
      if (target && target.status === "active") {
        target.confidence = Math.min(1, target.confidence + 0.05);
      }
    }
  }

  return { newEntries, newSignals, witnessSpecs, ripples };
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
  if (e.observed_at) d.observed_at = e.observed_at;
  if (e.derived_from?.length) d.derived_from = e.derived_from;
  if (e.inferred_from?.length) d.inferred_from = e.inferred_from;
  if (e.witness) {
    const w = e.witness;
    d.witness = { kind: w.kind, target: w.target, ...(w.expect ? { expect: w.expect } : {}), ...(w.pins?.length ? { pins: w.pins.length } : {}), ...(w.also?.length ? { also_watching: w.also.map(a => a.target) } : {}), state: w.state, checks: w.checks, ...(w.last_checked_at ? { last_checked_at: w.last_checked_at } : {}), ...(w.detail ? { detail: w.detail } : {}) };
  }
  if (e.risk) d.risk = e.risk;
  return d;
}

export function signalDict(s: Signal) {
  return {
    id: s.id, type: s.type, content: s.content,
    origin_entry: s.origin_entry, priority: s.priority,
    status: s.status, addressed_by: s.addressed_by,
    iteration_created: s.iteration_created,
  };
}

export function docDict(d: { id: string; name: string; text: string; sections: string[]; sections_read: string[]; read_status: string }) {
  return {
    id: d.id, name: d.name, sections: d.sections,
    sections_read: d.sections_read, read_status: d.read_status,
    text_length: d.text.length,
  };
}
