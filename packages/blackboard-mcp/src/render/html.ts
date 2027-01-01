import { decisionsWithHypothesisBasis, measureLifecycleCollisions, openHypotheses, outstandingWork } from "../logic.js";
import type { Blackboard, BoardMeasurement, FileCheck } from "../types.js";

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fileIdentity(check: FileCheck | undefined): string {
  if (!check) return "no hash recorded";
  return check.actual_sha256 ? `${check.file_status} (${check.actual_sha256})` : check.file_status;
}

export function renderBlackboardExportHtml(
  board: Blackboard,
  { groundings, summary, staleness }: BoardMeasurement,
): { html: string; counts: { nodes: number; edges: number } } {
  const edges = board.records.reduce((sum, record) => sum + record.links.length, 0);
  const model = JSON.stringify(board).replace(/&/g, "\\u0026").replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const supported = new Set(summary.supported_by_verified);
  const rows = board.records.map(record => `<article class="record" data-search="${escapeHtml(`${record.content} ${record.anchors.join(" ")}`.toLowerCase())}">
<header><strong>${escapeHtml(record.id)}</strong> <span>${escapeHtml(record.type)}</span> <span>${escapeHtml(record.status)}</span>${record.standing ? ` <span class="badge">${escapeHtml(record.standing)}</span>` : ""}</header>
<p>${escapeHtml(record.content)}</p>
<details><summary>Evidence and dependencies</summary><dl>
<dt>Source</dt><dd>${escapeHtml(record.provenance.source_id || "none")}</dd>
<dt>Grounding at export</dt><dd>${escapeHtml(groundings.get(record)?.grounding)} (${escapeHtml(groundings.get(record)?.check_reason)})</dd>
<dt>Verified-basis support</dt><dd>${supported.has(record.id) ? "yes" : "no"}</dd>
<dt>Recorded file SHA-256</dt><dd>${escapeHtml(record.provenance.file_sha256 || "none")}</dd>
<dt>Measured file identity</dt><dd>${escapeHtml(fileIdentity(groundings.get(record)?.file_check))}</dd>
<dt>Locator</dt><dd>${escapeHtml(record.provenance.locator || "none")}</dd>
<dt>Agent-declared verification</dt><dd>${escapeHtml(record.provenance.verification_status)}</dd>
<dt>Quote</dt><dd>${escapeHtml(record.provenance.quote || "none")}</dd>
<dt>Atlas pointer</dt><dd>${escapeHtml(record.provenance.atlas_ptr || "none")}</dd>
<dt>Anchors</dt><dd>${escapeHtml(record.anchors.join(" | ") || "none")}</dd>
<dt>Closure basis</dt><dd>${escapeHtml(record.closure_basis.join(", ") || "none")}</dd>
</dl></details></article>`).join("\n");
  const tags = (board.tags || []).map(tag => `<span class="badge">${escapeHtml(tag)}</span>`).join(" ");
  const work = outstandingWork(board);
  const collisions = measureLifecycleCollisions(board);
  const idList = (sections: ReadonlyArray<readonly [string, string[]]>) => sections
    .map(([label, ids]) => `<dt>${label} (${ids.length})</dt><dd>${escapeHtml(ids.join(", ") || "none")}</dd>`).join("\n");
  const outstanding = idList([
    ["Open questions", work.open_questions],
    ["Handoffs", work.handoffs],
    ["Unresolved challenges", work.unresolved_challenges],
    ["Reopened decisions", work.reopened_decisions],
    ["Open hypotheses", openHypotheses(board)],
    ["Decisions with hypothesis basis", decisionsWithHypothesisBasis(board)],
    ["Superseded active records", collisions.superseded_active_records],
    ["Competing decisions", collisions.competing_decisions],
    ["Prior active handoffs", collisions.prior_active_handoffs],
  ]);
  const measured = idList([
    ["Supported by verified basis", summary.supported_by_verified],
    ["Ungrounded records", summary.ungrounded_record_ids],
    ["Stale sources", staleness.stale_records.map(item => `${item.record_id}: ${item.source_id} (${item.reason})`)],
    ["Historical stale sources", staleness.historical_stale_records.map(item => `${item.record_id}: ${item.source_id} (${item.reason})`)],
    ["Stale decision candidates", staleness.stale_reopen_candidates],
  ]);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(board.task || board.id)} — Blackboard</title><style>
body{font:15px system-ui;max-width:1100px;margin:auto;padding:24px;background:#0b1017;color:#e7edf5}header.meta{color:#9fb0c3}
input{box-sizing:border-box;width:100%;padding:12px;margin:18px 0;border:1px solid #42536a;border-radius:6px;background:#121b26;color:inherit}
.record{padding:16px;margin:12px 0;border:1px solid #334257;border-radius:8px;background:#121923}.record header{display:flex;gap:12px}
.record span{color:#9fb0c3}.record p{white-space:pre-wrap}dt{font-weight:600;margin-top:8px}dd{margin-left:0;white-space:pre-wrap}
.badge{padding:1px 8px;border:1px solid #42536a;border-radius:10px;color:#9fb0c3}
</style></head><body><h1>${escapeHtml(board.task || board.id)}</h1>
<header class="meta">Board ${escapeHtml(board.id)} · revision ${board.revision} · ${board.records.length} records · ${edges} links</header>
${tags ? `<p class="tags">Tags: ${tags}</p>
` : ""}<section class="outstanding"><h2>Outstanding work</h2><dl>
${outstanding}
</dl></section>
<section class="measurement"><h2>Evidence at export</h2><dl>
<dt>Aggregate grounding</dt><dd>${escapeHtml(summary.grounding_status)}</dd>
${measured}
</dl></section>
<label for="filter">Filter records</label><input id="filter" type="search" placeholder="Text or anchor"><main id="records">${rows}</main>
<script>const board=${model};const filter=document.getElementById("filter");filter.addEventListener("input",()=>{const q=filter.value.trim().toLowerCase();document.querySelectorAll(".record").forEach(el=>{el.hidden=q&&!el.dataset.search.includes(q)})});</script>
</body></html>`;
  return { html, counts: { nodes: board.records.length, edges } };
}
