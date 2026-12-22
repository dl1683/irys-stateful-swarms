import type { Blackboard, Entry } from "../types.js";
import type { VerifyReport, ImpactReport, ReaffirmResult, RippleResult } from "../witness.js";
import { boxTop, boxMid, boxBot, boxLine, badge, truncate, BOX_W } from "./fmt.js";

function name(bb: Blackboard, id: string): string {
  const e = bb.entries.find(x => x.id === id);
  return e ? truncate(e.label || e.content, BOX_W - 24) : id;
}

export function renderVerify(bb: Blackboard, r: VerifyReport): string {
  const lines = [
    boxTop("Blackboard MCP", "bb_verify"),
    boxLine(`Live Witness · scope ${truncate(r.scope, 40)}`),
    boxLine(`${r.in_scope} of ${r.witnesses_on_board} witnesses in scope · ${r.checked} checked · ${r.cached} fresh from cache`),
    boxLine(`✓ ${r.holds.length} hold   ~ ${r.revised?.length ?? 0} revised   ✗ ${r.broken.length} broke   ? ${r.unreachable.length} unreachable   ↺ ${r.restored.length} restored`),
  ];
  if (r.broken.length) {
    lines.push(boxMid("Broken: No Longer True"));
    for (const b of r.broken) {
      lines.push(boxLine(`✗ ${b.entry.padEnd(4)} ${name(bb, b.entry)}`));
      lines.push(boxLine(`       ${truncate(b.detail, BOX_W - 12)}`));
      if (b.at_risk.length) lines.push(boxLine(`       blast radius: ${truncate(b.at_risk.join(", "), BOX_W - 26)}`));
      if (b.signal) lines.push(boxLine(`       opened ${b.signal}: re-verify before answering`));
    }
  }
  if (r.revised?.length) {
    lines.push(boxMid("Revised: Value Moved, Line Still There"));
    for (const x of r.revised) {
      lines.push(boxLine(`~ ${x.entry.padEnd(4)} ${truncate(x.detail, BOX_W - 12)}`));
      for (const c of x.recomputed) lines.push(boxLine(`       recomputed ${c.entry}: ${String(c.from)} → ${String(c.to)}`));
      if (x.still_hold.length) lines.push(boxLine(`       re-run, unchanged: ${truncate(x.still_hold.join(", "), BOX_W - 30)}`));
      if (x.at_risk.length) lines.push(boxLine(`       at risk: ${truncate(x.at_risk.join(", "), BOX_W - 22)}`));
    }
  }
  if (r.restored.length) {
    lines.push(boxMid("Restored: True Again"));
    for (const x of r.restored) lines.push(boxLine(`↺ ${x.entry.padEnd(4)} ${name(bb, x.entry)}${x.released.length ? ` · released ${x.released.join(", ")}` : ""}`));
  }
  if (r.unreachable.length) {
    lines.push(boxMid("Unreachable (Not Treated As Changed)"));
    for (const u of r.unreachable) lines.push(boxLine(`? ${u.entry.padEnd(4)} ${truncate(u.detail, BOX_W - 12)}`));
  }
  if (r.closed_signals.length) lines.push(boxLine(`Closed signals: ${r.closed_signals.join(", ")}`));
  lines.push(boxBot());
  return lines.join("\n");
}

export function renderImpact(bb: Blackboard, r: ImpactReport): string {
  const lines = [
    boxTop("Blackboard MCP", "bb_impact"),
    boxLine(`If ${r.entry} were false: ${name(bb, r.entry)}`),
    boxLine(`${r.blast_radius.length} entr${r.blast_radius.length === 1 ? "y" : "ies"} would be at risk · ${r.cited_conclusions_affected.length} cited conclusion(s)`),
  ];
  lines.push(boxMid("Blast Radius"));
  if (!r.blast_radius.length) lines.push(boxLine("nothing rests on it"));
  for (const b of r.blast_radius) {
    const mark = b.cited ? "★" : " ";
    lines.push(boxLine(`${"  ".repeat(Math.min(b.depth - 1, 4))}${mark} ${b.id.padEnd(4)} ${badge(b.type)} ${b.probable ? "~" : "→"} ${truncate(b.label, BOX_W - 24 - 2 * b.depth)}`));
  }
  lines.push(boxMid("Rests On"));
  if (!r.rests_on.length) lines.push(boxLine("no recorded premises"));
  for (const p of r.rests_on) {
    lines.push(boxLine(`${"  ".repeat(Math.min(p.depth - 1, 4))}${p.id.padEnd(4)} ${p.probable ? "~" : "←"} ${truncate(p.label, BOX_W - 34)}${p.witness ? ` [${p.witness}]` : ""}`));
  }
  lines.push(boxLine("★ cited in the answer   → stated link   ~ inferred link"));
  lines.push(boxBot());
  return lines.join("\n");
}

export function renderReaffirm(bb: Blackboard, verdict: string, r: ReaffirmResult): string {
  const lines = [
    boxTop("Blackboard MCP", "bb_reaffirm"),
    boxLine(`Verdict: ${verdict}`),
  ];
  for (const id of r.restored) lines.push(boxLine(`✓ ${id.padEnd(4)} restored · ${name(bb, id)}`));
  for (const id of r.retracted) lines.push(boxLine(`↻ ${id.padEnd(4)} retracted · ${name(bb, id)}`));
  for (const x of r.rippled) if (x.at_risk.length) lines.push(boxLine(`△ ${x.root} retraction put ${x.at_risk.join(", ")} at risk`));
  if (r.released.length) lines.push(boxLine(`Released: ${r.released.join(", ")}`));
  if (r.closed_signals.length) lines.push(boxLine(`Closed signals: ${r.closed_signals.join(", ")}`));
  for (const s of r.skipped) lines.push(boxLine(`· ${s.id} skipped: ${s.reason}`));
  lines.push(boxBot());
  return lines.join("\n");
}

export function renderWitnessAttach(bb: Blackboard, attached: Entry[], errors: Array<{ id: string; error: string }>): string {
  const lines = [boxTop("Blackboard MCP", "bb_witness")];
  for (const e of attached) {
    const w = e.witness!;
    lines.push(boxLine(`✓ ${e.id.padEnd(4)} ${w.kind} witness on ${truncate(w.target, 40)}${w.expect ? " (expect text)" : " (fingerprint)"}`));
  }
  for (const x of errors) lines.push(boxLine(`✗ ${x.id.padEnd(4)} ${truncate(x.error, BOX_W - 12)}`));
  lines.push(boxBot());
  return lines.join("\n");
}

/** Extra lines appended to other tools' output when Live Witness did something. */
export function liveWitnessNotes(bb: Blackboard, opts: {
  entries?: Entry[];
  ripples?: RippleResult[];
  witnessErrors?: Array<{ id: string; error: string }>;
  reactiveErrors?: Array<{ id: string; error: string }>;
  verify?: VerifyReport;
}): string {
  const out: string[] = [];
  const witnessed = (opts.entries ?? []).filter(e => e.witness);
  const inferred = (opts.entries ?? []).filter(e => e.inferred_from?.length);
  const born = (opts.entries ?? []).filter(e => e.status === "at_risk");
  if (witnessed.length) out.push(`Live Witness: ${witnessed.length} witness(es) attached (${witnessed.map(e => `${e.id}:${e.witness!.kind}`).join(", ")}).`);
  if (inferred.length) out.push(`Live Witness: inferred lineage ${inferred.map(e => `${e.id}←${e.inferred_from!.join("+")}`).join(", ")}.`);
  if (born.length) out.push(`Live Witness: ${born.map(e => e.id).join(", ")} start at risk: built on facts that no longer hold.`);
  for (const r of opts.ripples ?? []) if (r.at_risk.length) out.push(`Live Witness: ${r.root} changed; ${r.at_risk.join(", ")} now at risk${r.signal ? ` (${r.signal.id})` : ""}.`);
  for (const x of opts.witnessErrors ?? []) out.push(`Live Witness: no witness on ${x.id}: ${x.error}`);
  for (const x of opts.reactiveErrors ?? []) out.push(`Live Witness: ${x.id}: ${x.error}`);
  const ruled = (opts.entries ?? []).filter(e => e.rule);
  if (ruled.length) out.push(`Live Witness: ${ruled.map(e => `${e.id} = ${e.rule!.expr} → ${String(e.rule!.is)}`).join("; ")}. Re-run when its inputs change.`);
  if (opts.verify) {
    const v = opts.verify;
    if (v.in_scope) out.push(`Live Witness: checked ${v.checked} of ${v.witnesses_on_board} witnesses (${v.cached} cached) · ${v.holds.length} hold, ${v.broken.length} broke${v.broken.length ? ` (${v.broken.map(b => b.entry).join(", ")})` : ""}, ${v.unreachable.length} unreachable.`);
    for (const r of v.revised ?? []) {
      out.push(`Live Witness: ${r.entry} REVISED: ${r.detail}. Its text now states the new value.`);
      for (const c of r.recomputed) out.push(`Live Witness: ${c.entry} RECOMPUTED: was ${String(c.from)}, now ${String(c.to)}. Its text has been rewritten; cite the new text.`);
      if (r.still_hold.length) out.push(`Live Witness: ${r.still_hold.join(", ")} re-run and unchanged: still hold.`);
      if (r.at_risk.length) out.push(`Live Witness: ${r.at_risk.join(", ")} at risk: they state the old value in prose. Re-check and rewrite them.`);
    }
    for (const b of v.broken) out.push(`Live Witness: ${b.entry} is STALE: ${b.detail}${b.at_risk.length ? `; ${b.at_risk.join(", ")} rest on it and are at risk` : ""}. Do not cite it: re-read the source and record what it says now.`);
  }
  const stale = bb.entries.filter(e => e.status === "stale");
  if (stale.length && !opts.entries) out.push(`Live Witness: stale (do not cite until re-checked): ${stale.map(e => e.id).join(", ")}.`);
  return out.length ? "\n" + out.join("\n") : "";
}
