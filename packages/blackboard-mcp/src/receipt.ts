/**
 * Answer receipts: what an answer rested on, kept so it can be checked again later.
 *
 * When an agent answers, it can issue a receipt: the question, the answer, and for each
 * fact and conclusion behind it, what it said and where it came from (the exact source
 * lines). Checking the receipt later re-runs every witness and says whether the answer
 * still holds, or exactly what changed and what that changed in the answer.
 *
 * A receipt is a plain JSON file. Facts witnessed on files and web pages can be checked
 * from the receipt alone, without the blackboard (see receipt_cli.ts).
 */
import { randomUUID } from "crypto";
import { readFile } from "fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "fs";
import { join, resolve, relative, isAbsolute } from "path";
import type { Blackboard, Entry, Scalar } from "./types.js";
import { stateDir } from "./store.js";
import { buildGraph, ancestors, isCited, norm, htmlToText } from "./witness.js";

export interface ReceiptItem {
  entry: string;
  label: string;
  said: string;
  status: Entry["status"];
  rests_on: string[];
  value?: { name: string; is: Scalar };
  rule?: { expr: string; given?: Record<string, Scalar | boolean>; is?: Scalar | boolean };
  witness?: { kind: string; target: string; expect?: string; lines: string[]; also?: Array<{ target: string; lines: string[] }> };
}

export interface Receipt {
  kind: "blackboard-answer-receipt";
  version: 1;
  id: string;
  blackboard_id: string;
  task: string;
  question: string;
  answer: string;
  issued_at: string;
  /** The entries the answer cites, in the order given */
  cites: string[];
  items: ReceiptItem[];
}

export interface ReceiptChange {
  entry: string;
  label: string;
  /** cited directly by the answer, or something a cited entry rests on */
  role: "cited" | "premise";
  was: string;
  now: string;
  status_was: string;
  status_now: string;
  why: string;
}

export interface ReceiptCheck {
  receipt: string;
  question: string;
  issued_at: string;
  checked_at: string;
  verdict: "holds" | "changed";
  changes: ReceiptChange[];
  unchanged: string[];
  /** One sentence a person can read */
  summary: string;
}

const receiptsDir = (bbId: string) => {
  const d = join(stateDir(bbId), "receipts");
  mkdirSync(d, { recursive: true });
  return d;
};

function itemFor(e: Entry, g: ReturnType<typeof buildGraph>): ReceiptItem {
  const w = e.witness;
  return {
    entry: e.id,
    label: e.label,
    said: e.content,
    status: e.status,
    rests_on: [...(g.premises.get(e.id)?.keys() ?? [])],
    ...(e.value ? { value: { name: e.value.name, is: e.value.is } } : {}),
    ...(e.rule ? { rule: { expr: e.rule.expr, ...(e.rule.given ? { given: e.rule.given } : {}), is: e.rule.is } } : {}),
    ...(w ? {
      witness: {
        kind: w.kind, target: w.target, ...(w.expect ? { expect: w.expect } : {}),
        lines: [...new Set([...(w.pins ?? []), ...(e.value?.line ? [e.value.line] : [])])],
        ...(w.also?.length ? { also: w.also.map(a => ({ target: a.target, lines: a.pins })) } : {}),
      },
    } : {}),
  };
}

/** Issue a receipt for an answer. `cites` defaults to every entry the answer would cite. */
export function issueReceipt(bb: Blackboard, question: string, answer: string, cites?: string[]): Receipt {
  const g = buildGraph(bb);
  const byId = new Map(bb.entries.map(e => [e.id, e]));
  const cited = (cites?.length ? cites : bb.entries.filter(isCited).map(e => e.id)).filter(id => byId.has(id));
  const all = [...new Set([...cited, ...ancestors(g, cited).keys()])];
  const r: Receipt = {
    kind: "blackboard-answer-receipt",
    version: 1,
    id: `rcpt-${randomUUID().slice(0, 8)}`,
    blackboard_id: bb.id,
    task: bb.task,
    question,
    answer,
    issued_at: new Date().toISOString(),
    cites: cited,
    items: all.map(id => itemFor(byId.get(id)!, g)),
  };
  writeFileSync(join(receiptsDir(bb.id), `${r.id}.json`), JSON.stringify(r, null, 2), "utf-8");
  return r;
}

export function receiptPath(bbId: string, id: string): string {
  return join(receiptsDir(bbId), `${id}.json`);
}

export function loadReceipt(bbId: string, id: string): Receipt | null {
  const f = receiptPath(bbId, id);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf-8")) : null;
}

export function listReceipts(bbId: string): Array<{ id: string; question: string; issued_at: string }> {
  const d = receiptsDir(bbId);
  return readdirSync(d).filter(f => f.endsWith(".json")).map(f => {
    const r: Receipt = JSON.parse(readFileSync(join(d, f), "utf-8"));
    return { id: r.id, question: r.question, issued_at: r.issued_at };
  }).sort((a, b) => a.issued_at.localeCompare(b.issued_at));
}

function whyChanged(e: Entry | undefined): string {
  if (!e) return "the entry is no longer on the blackboard";
  const rev = e.revisions?.[e.revisions.length - 1];
  if (e.status === "stale") return e.witness?.detail ?? "its witness no longer holds";
  if (e.status === "at_risk") return e.risk ? `it rests on ${e.risk.lost.join(", ")}, which changed` : "it rests on a fact that changed";
  if (e.status === "superseded") return "a newer entry replaced it";
  if (e.status === "retracted") return "it was withdrawn";
  if (rev) return rev.reason;
  return "its text changed";
}

/**
 * Compare a receipt with the board as it is now. Call after verifying the receipt's entries,
 * so revisions and stale facts are current.
 */
export function compareReceipt(bb: Blackboard, r: Receipt): ReceiptCheck {
  const byId = new Map(bb.entries.map(e => [e.id, e]));
  const cited = new Set(r.cites);
  const changes: ReceiptChange[] = [];
  const unchanged: string[] = [];
  for (const it of r.items) {
    const e = byId.get(it.entry);
    const now = e?.content ?? "";
    const statusNow = e?.status ?? "removed";
    const healthyBefore = it.status === "active" || it.status === "disputed";
    const healthyNow = statusNow === "active" || statusNow === "disputed";
    if (e && norm(now) === norm(it.said) && healthyNow === healthyBefore) { unchanged.push(it.entry); continue; }
    changes.push({
      entry: it.entry, label: it.label, role: cited.has(it.entry) ? "cited" : "premise",
      was: it.said, now, status_was: it.status, status_now: statusNow, why: whyChanged(e),
    });
  }
  // Cited entries first, then the facts under them.
  changes.sort((a, b) => (a.role === b.role ? 0 : a.role === "cited" ? -1 : 1));
  const citedChanged = changes.filter(c => c.role === "cited");
  const summary = !changes.length
    ? `This answer still holds: all ${r.items.length} facts and conclusions behind it are unchanged.`
    : citedChanged.length
      ? `This answer no longer holds: ${citedChanged.length} of the ${r.cites.length} statements it cites changed, because ${changes.find(c => c.role === "premise")?.why ?? citedChanged[0].why}.`
      : `The answer's statements read the same, but ${changes.length} fact${changes.length === 1 ? "" : "s"} under them changed: ${changes[0].why}. Check it before relying on it.`;
  return {
    receipt: r.id, question: r.question, issued_at: r.issued_at, checked_at: new Date().toISOString(),
    verdict: changes.length ? "changed" : "holds", changes, unchanged, summary,
  };
}

// ── Checking a receipt without the blackboard ─────────────────────────

export interface OfflineLine { entry: string; label: string; target: string; state: "holds" | "changed" | "unreachable" | "needs the blackboard"; missing?: string[] }

async function readTarget(kind: string, target: string, projectDir: string): Promise<string | undefined> {
  if (kind === "file") {
    const abs = resolve(projectDir, target);
    const rel = relative(projectDir, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) return;
    try { return await readFile(abs, "utf-8"); } catch { return ""; }
  }
  if (kind === "url") {
    try {
      const res = await fetch(target, { headers: { "user-agent": "blackboard-receipt-check" } });
      if (res.status === 404 || res.status === 410) return "";
      if (!res.ok) return;
      const body = await res.text();
      return /^\s*</.test(body) ? htmlToText(body) : body;
    } catch { return; }
  }
  return;
}

/** Check each witnessed line in a receipt directly against its file or web page. */
export async function checkReceiptOffline(r: Receipt, projectDir: string): Promise<OfflineLine[]> {
  const out: OfflineLine[] = [];
  for (const it of r.items) {
    const w = it.witness;
    if (!w) continue;
    if (w.kind === "source") { out.push({ entry: it.entry, label: it.label, target: w.target, state: "needs the blackboard" }); continue; }
    const targets = [{ target: w.target, lines: [...w.lines, ...(w.expect ? [w.expect] : [])] }, ...(w.also ?? [])];
    let state: OfflineLine["state"] = "holds";
    const missing: string[] = [];
    for (const t of targets) {
      const text = await readTarget(w.kind === "url" && t !== targets[0] ? "file" : w.kind, t.target, projectDir);
      if (text === undefined) { state = "unreachable"; continue; }
      const flat = norm(text);
      for (const l of t.lines) if (!flat.includes(norm(l))) missing.push(`${t.target}: ${l}`);
    }
    if (missing.length) state = "changed";
    out.push({ entry: it.entry, label: it.label, target: w.target, state, ...(missing.length ? { missing } : {}) });
  }
  return out;
}
