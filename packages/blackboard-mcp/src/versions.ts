import type { Blackboard, Document, Entry, VersionCheck } from "./types.js";
import { addEntriesToBb } from "./logic.js";
import { genSignalId } from "./store.js";
import { Matcher } from "./match/match.js";
import { parseDoc } from "./match/text.js";
import { downstream } from "./match/depend.js";

const isLive = (e: Entry) => e.status === "active" || e.status === "disputed";

/** The document that replaced this one, if any. */
export function successorOf(bb: Blackboard, docId: string): Document | undefined {
  return bb.documents.find(d => d.version_of === docId);
}

/** Every earlier version of a document, newest first. */
function earlierVersions(bb: Blackboard, doc: Document): Document[] {
  const out: Document[] = [];
  let next = doc.version_of;
  while (next) {
    const d = bb.documents.find(x => x.id === next);
    if (!d || out.includes(d)) break;
    out.push(d);
    next = d.version_of;
  }
  return out;
}

function flag(bb: Blackboard, entry: Entry, type: "source_gap" | "convergence_gap", content: string): void {
  entry.status = "disputed";
  bb.signals.push({
    id: genSignalId(), type, content, origin_entry: entry.id, priority: "high",
    status: "open", addressed_by: null, iteration_created: bb.iteration,
  });
}

/**
 * Re-check every live entry that cites an earlier version of `doc`.
 *  - changed: an observation is superseded by a new one quoting the new clause
 *  - review:  the entry is disputed, which blocks convergence until someone reads both clauses
 *  - holds / reworded: left active
 * Conclusions that rest on a changed or disputed entry are disputed as well.
 */
export function recheckEntries(bb: Blackboard, doc: Document): { replacements: Entry[]; conclusions: Entry[] } {
  const next = parseDoc(doc.text);
  const checks: VersionCheck[] = [];
  const replacements: Entry[] = [];
  const seen = new Set<string>();

  // An entry that held in v2 still cites v1, so v3 has to be checked against v1 too.
  for (const prev of earlierVersions(bb, doc)) {
    const citing = bb.entries.filter(e => isLive(e) && !seen.has(e.id) && (e.source?.document === prev.id || e.source?.document === prev.name));
    if (!citing.length) continue;
    const matcher = new Matcher(parseDoc(prev.text), next);
    for (const entry of citing) {
      seen.add(entry.id);
      const r = matcher.check(entry.source!.evidence || entry.content);
      checks.push({ entry_id: entry.id, verdict: r.verdict, reason: r.reason, old_text: r.old.text, new_text: r.new?.text ?? null });
      if (r.verdict === "changed" && r.new && entry.type === "observation") {
        replacements.push(...addEntriesToBb(bb, [{
          type: "observation", label: entry.label, content: r.new.text, tags: entry.tags,
          source: { document: doc.id, section: "", evidence: r.new.text },
          confidence: Math.min(entry.confidence, 0.8), supersedes_entries: [entry.id],
        }], "version-check").newEntries);
      } else if (r.verdict === "changed" || r.verdict === "review") {
        flag(bb, entry, "source_gap", `Re-check ${entry.id} against ${doc.id} (${doc.name}): ${r.reason}`);
      }
    }
  }
  doc.version_checks = checks;

  const stale = checks.filter(c => c.verdict === "changed" || c.verdict === "review").map(c => c.entry_id);
  const conclusions: Entry[] = [];
  for (const [id, via] of downstream(bb.entries, stale)) {
    const entry = bb.entries.find(e => e.id === id)!;
    if (entry.status !== "active") continue;
    flag(bb, entry, "convergence_gap", `${id} rests on ${via}, which ${doc.id} (${doc.name}) no longer supports. Work it out again.`);
    conclusions.push(entry);
  }
  return { replacements, conclusions };
}

export interface StaleFinding extends VersionCheck {
  doc_id: string;
  label: string;
  status: Entry["status"];
  replaced_by: string | null;
}

export interface StaleReport {
  findings: StaleFinding[];
  /** Live entries resting on something superseded, retracted or disputed, however it got that way */
  conclusions: Array<{ entry_id: string; label: string; content: string; status: Entry["status"]; rests_on: string }>;
  /** Entries still waiting for someone to settle them */
  unresolved: number;
}

export function staleFindings(bb: Blackboard, docId?: string): StaleReport {
  const byId = new Map(bb.entries.map(e => [e.id, e]));
  const findings: StaleFinding[] = [];
  for (const doc of bb.documents) {
    if (docId && doc.id !== docId) continue;
    for (const c of doc.version_checks ?? []) {
      const entry = byId.get(c.entry_id);
      if (!entry || (c.verdict !== "changed" && c.verdict !== "review")) continue;
      const by = bb.entries.find(e => e.supersedes_entries.includes(entry.id));
      findings.push({ ...c, doc_id: doc.id, label: entry.label, status: entry.status, replaced_by: by?.id ?? null });
    }
  }
  const roots = docId ? findings.map(f => f.entry_id) : bb.entries.filter(e => e.status !== "active").map(e => e.id);
  const conclusions = [...downstream(bb.entries, roots)].flatMap(([id, via]) => {
    const e = byId.get(id)!;
    return isLive(e)
      ? [{ entry_id: id, label: e.label, content: e.content, status: e.status, rests_on: via }]
      : [];
  });
  const open = new Set([...findings.filter(f => f.status === "disputed").map(f => f.entry_id), ...conclusions.map(c => c.entry_id)]);
  return { findings, conclusions, unresolved: open.size };
}
