/**
 * Memo view: a blackboard read as a numbered memo, with margin notes saying where each
 * paragraph comes from and whether it still holds. When a source changed, the memo shows
 * as a redline: what it said when written, struck through, and what it says now.
 *
 * Self-contained HTML; no fonts or scripts are fetched.
 */
import type { Blackboard, Entry, Scalar } from "../types.js";
import { buildGraph } from "../witness.js";
import { listReceipts, loadReceipt, compareReceipt } from "../receipt.js";
import { namesIn } from "../reactive.js";
import { formatDate, isDate } from "../dates.js";

export interface MemoHeader { to?: string; from?: string; date?: string; re?: string; note?: string }

const SECTION: Record<Entry["type"], string> = {
  observation: "What the sources say",
  analysis: "Analysis",
  calculation: "Analysis",
  strategy: "Advice",
  gap: "Open points",
};
const ORDER: Entry["type"][] = ["observation", "analysis", "calculation", "strategy", "gap"];

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function show(v: unknown): string {
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number") return v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  if (isDate(v)) return formatDate(v);
  return String(v);
}

const human = (name: string) => name.replace(/_/g, " ");

function working(expr: string, vals: Record<string, unknown>): string {
  return expr
    .replace(/[A-Za-z_]\w*/g, w => (w in vals ? show(vals[w]) : w === "round" || w === "min" || w === "max" ? w : w))
    .replace(/>=/g, "≥").replace(/<=/g, "≤").replace(/!=/g, "≠").replace(/==/g, "=")
    .replace(/\*/g, "×").replace(/\//g, "÷").replace(/&&/g, "and").replace(/\|\|/g, "or");
}

export function renderMemoHtml(bb: Blackboard, header: MemoHeader = {}): string {
  const g = buildGraph(bb);
  const live = bb.entries.filter(e => e.status !== "retracted" && e.status !== "superseded");
  // Sections in a fixed order; within a section, the order the entries were written.
  const sections = [...new Set(ORDER.map(t => SECTION[t]))];
  const ordered = sections.flatMap(sec => live.filter(e => SECTION[e.type] === sec));
  const para = new Map(ordered.map((e, i) => [e.id, i + 1]));
  const byId = new Map(bb.entries.map(e => [e.id, e]));

  // Values now and as written, by name.
  const now: Record<string, unknown> = {};
  const was: Record<string, unknown> = {};
  const owner = new Map<string, string>();
  for (const e of live) {
    if (!e.value) continue;
    now[e.value.name] = e.value.is;
    was[e.value.name] = e.revisions?.length ? e.revisions[0].from : e.value.is;
    owner.set(e.value.name, e.id);
  }

  const docName = (id: string) => bb.documents.find(d => d.id === id)?.name ?? id;
  const changedAt = bb.entries.flatMap(e => e.revisions ?? []).map(r => r.at).sort()[0];

  const items = ordered.map(e => {
    const first = e.revisions?.[0];
    const last = e.revisions?.[e.revisions.length - 1];
    const premises = [...(g.premises.get(e.id)?.keys() ?? [])].filter(id => para.has(id));
    const inputsRevised = premises.some(id => byId.get(id)?.revisions?.length);
    let rule: Record<string, unknown> | undefined;
    if (e.rule) {
      const names = namesIn(e.rule.expr);
      const given = e.rule.given ?? {};
      const vNow: Record<string, unknown> = { ...given }, vWas: Record<string, unknown> = { ...given };
      for (const n of names) if (!(n in given)) { vNow[n] = now[n]; vWas[n] = was[n]; }
      rule = {
        inputs: names.filter(n => !(n in given)).map(n => ({ name: human(n), para: owner.has(n) ? para.get(owner.get(n)!) : undefined, changed: !!(owner.has(n) && byId.get(owner.get(n)!)?.revisions?.length) })),
        simple: !e.rule.expr.includes("?"),
        result_now: show(e.rule.is),
        result_was: show(first ? first.from : e.rule.is),
        given: Object.entries(given).map(([k, v]) => `${human(k)} ${show(v)}`),
        now: `${working(e.rule.expr, vNow)} → ${show(e.rule.is)}`,
        was: `${working(e.rule.expr, vWas)} → ${show(first ? first.from : e.rule.is)}`,
        rerun_same: inputsRevised && !e.revisions?.length,
      };
    }
    const src = e.source?.document ? `${docName(e.source.document)}${e.source.section ? `, ${e.source.section}` : ""}` : e.witness?.kind === "file" || e.witness?.kind === "url" ? e.witness.target : undefined;
    return {
      id: e.id,
      n: para.get(e.id),
      type: e.type,
      section: SECTION[e.type],
      label: e.label,
      was: first ? first.content_before : e.content,
      now: e.content,
      status: e.status,
      revised: !!e.revisions?.length,
      reason: last?.reason,
      revised_at: last?.at,
      line_was: first?.line_before ?? e.value?.line,
      line_now: e.value?.line,
      value: e.value ? { name: human(e.value.name), was: show(was[e.value.name]), now: show(e.value.is) } : undefined,
      rule,
      source: src,
      checked: e.witness?.last_checked_at ? fmtTime(e.witness.last_checked_at) : undefined,
      witness_detail: e.status === "stale" ? e.witness?.detail : undefined,
      rests_on: premises.map(id => para.get(id)),
      lost: (e.risk?.lost ?? []).map(id => para.get(id)).filter(Boolean),
    };
  });

  const receipts = listReceipts(bb.id);
  const latest = receipts.length ? loadReceipt(bb.id, receipts[receipts.length - 1].id) : null;
  const check = latest ? compareReceipt(bb, latest) : null;
  const receipt = latest && check ? {
    id: latest.id,
    question: latest.question,
    answer: latest.answer,
    issued: `${fmtDate(latest.issued_at)}, ${fmtTime(latest.issued_at)}`,
    checked: `${fmtDate(check.checked_at)}, ${fmtTime(check.checked_at)}`,
    verdict: check.verdict,
    summary: check.summary.replace(/([a-z])_([a-z])/g, "$1 $2"),
    cites: latest.cites.map(id => para.get(id)).filter(Boolean),
    changed: check.changes.map(c => para.get(c.entry)).filter(Boolean),
  } : null;

  const counts = {
    rewritten: items.filter(i => i.revised).length,
    review: items.filter(i => i.status === "at_risk" || i.status === "stale").length,
    hold: items.filter(i => !i.revised && i.status !== "at_risk" && i.status !== "stale").length,
  };
  const data = {
    re: header.re ?? bb.task,
    to: header.to,
    from: header.from,
    date: header.date ?? fmtDate(bb.created_at),
    note: header.note,
    changed_on: changedAt ? `${fmtDate(changedAt)}, ${fmtTime(changedAt)}` : undefined,
    changed_sources: [...new Set(items.filter(i => i.revised && !i.rule && i.source).map(i => i.source as string))],
    checked_at: (() => { const t = bb.entries.map(e => e.witness?.last_checked_at).filter((x): x is string => !!x).sort().pop(); return t ? fmtTime(t) : undefined; })(),
    counts,
    items,
    receipt,
  };
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return PAGE.replace("__TITLE__", esc(data.re)).replace("__DATA__", json);
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
  :root {
    --desk: #E2E5E1;
    --paper: #FFFFFF;
    --ink: #23292E;
    --muted: #5F676D;
    --hair: #D3D7D4;
    --del: #A1302A;
    --ins: #1D5C8F;
    --review: #9A6210;
    --serif: Charter, "Bitstream Charter", "Sitka Text", Cambria, Georgia, serif;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  }
  * { box-sizing: border-box; }
  html { background: var(--desk); }
  body { margin: 0; color: var(--ink); font: 400 15px/1.5 var(--sans); -webkit-font-smoothing: antialiased; }

  .bar { position: sticky; top: 0; z-index: 5; background: var(--desk); border-bottom: 1px solid #CBD0CC; }
  .bar-in { max-width: 1120px; margin: 0 auto; padding: 10px 24px; display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
  .bar h1 { font: 600 14px/1.3 var(--sans); margin: 0; flex: 1 1 240px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .seg { display: inline-flex; border: 1px solid #AEB5B0; border-radius: 6px; overflow: hidden; background: #F3F4F2; }
  .seg input { position: absolute; opacity: 0; pointer-events: none; }
  .seg label { padding: 5px 12px; font: 500 13px/1.3 var(--sans); cursor: pointer; color: var(--muted); }
  .seg label + input + label, .seg input + label + input + label { border-left: 1px solid #AEB5B0; }
  .seg input:checked + label { background: var(--ink); color: #fff; }
  .seg input:focus-visible + label { outline: 2px solid var(--ins); outline-offset: -2px; }
  .seg input:disabled + label { cursor: default; opacity: .5; }
  .marks { font: 500 13px/1.3 var(--sans); color: var(--muted); display: inline-flex; gap: 6px; align-items: center; cursor: pointer; }
  .marks input { accent-color: var(--ink); }

  .desk { max-width: 1120px; margin: 0 auto; padding: 28px 24px 80px; }
  .sheet { position: relative; background: var(--paper); width: 100%; max-width: 760px; padding: 64px 72px 56px; box-shadow: 0 1px 2px rgba(35,41,46,.12), 0 8px 24px -12px rgba(35,41,46,.18); }
  .row { display: grid; grid-template-columns: minmax(0, 760px) minmax(220px, 1fr); gap: 0 28px; align-items: start; }

  .notice { margin: -24px -24px 36px; padding: 12px 24px; border-left: 3px solid var(--ins); background: #F2F6F9; font: 400 14px/1.5 var(--sans); color: var(--ink); display: none; }
  .now .notice { display: block; }
  .notice b { font-weight: 600; }

  .head { font: 400 15px/1.55 var(--serif); border-bottom: 1px solid var(--ink); padding-bottom: 18px; margin-bottom: 28px; }
  .head .kind { font: 700 22px/1.2 var(--serif); letter-spacing: .01em; margin: 0 0 18px; }
  .head dl { display: grid; grid-template-columns: 64px 1fr; gap: 2px 12px; margin: 0; }
  .head dt { font: 400 13px/1.9 var(--sans); color: var(--muted); }
  .head dd { margin: 0; }
  .head .re { font-weight: 700; }

  h2 { font: 700 16px/1.3 var(--serif); margin: 34px 0 10px; }
  .p { position: relative; font: 400 16.5px/1.62 var(--serif); margin: 0 0 14px; padding-left: 34px; }
  .p .n { position: absolute; left: 0; top: 0; font: 400 14px/1.85 var(--serif); color: var(--muted); font-variant-numeric: tabular-nums; }
  .p .bar-l { position: absolute; left: -40px; top: 4px; bottom: 4px; width: 3px; border-radius: 1px; display: none; }
  .now .p.revised .bar-l { display: block; background: var(--ins); }
  .now .p.review .bar-l { display: block; background: repeating-linear-gradient(to bottom, var(--review) 0 6px, transparent 6px 10px); }
  .p .text { display: block; }
  del { color: var(--del); text-decoration: line-through; text-decoration-thickness: 1.5px; }
  del + ins { margin-left: .25em; }
  ins { color: var(--ins); text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 3px; }
  .clean del { display: none; }
  .clean ins { color: inherit; text-decoration: none; }

  .note { font: 400 13px/1.5 var(--sans); color: var(--muted); padding: 2px 0 14px; position: relative; }
  .note::before { content: ""; position: absolute; left: -28px; top: 11px; width: 20px; border-top: 1px solid var(--hair); }
  .note .st { color: var(--ink); font-weight: 600; }
  .note .st.ins { color: var(--ins); text-decoration: none; }
  .note .st.rev { color: var(--review); }
  .note .st.del { color: var(--del); }
  .note q { quotes: none; display: block; margin-top: 4px; font: 400 13px/1.45 var(--serif); color: var(--ink); }
  .note .work { display: block; margin-top: 4px; font-variant-numeric: tabular-nums; color: var(--ink); }

  .sign { margin-top: 36px; font: 400 15px/1.6 var(--serif); }
  .fine { margin-top: 28px; font: 400 12.5px/1.5 var(--sans); color: var(--muted); }

  .receipt { margin-top: 40px; padding-top: 18px; border-top: 1px dashed #9AA19C; font: 400 14px/1.55 var(--sans); }
  .receipt h3 { font: 600 14px/1.3 var(--sans); margin: 0 0 8px; }
  .receipt .q { font: 400 15px/1.55 var(--serif); margin: 0 0 6px; }
  .receipt .meta { color: var(--muted); font-size: 13px; margin: 8px 0 0; }
  .receipt .verdict { margin: 10px 0 0; font-weight: 600; }
  .receipt .verdict.bad { color: var(--del); }
  .receipt .verdict.ok { color: #2C6B47; }

  @media (prefers-reduced-motion: no-preference) {
    .reveal del, .reveal ins, .reveal .bar-l, .reveal .note .st { animation: show .45s ease-out both; animation-delay: calc(var(--i, 0) * 140ms); }
    @keyframes show { from { opacity: 0; } to { opacity: 1; } }
  }

  @media (max-width: 1040px) {
    .row { grid-template-columns: 1fr; }
    .note { padding: 0 0 16px 34px; }
    .note::before { display: none; }
  }
  @media (max-width: 640px) {
    .desk { padding: 12px 0 48px; }
    .sheet { padding: 36px 22px 32px; box-shadow: none; }
    .notice { margin: -12px -6px 28px; }
    .p { padding-left: 28px; font-size: 16px; }
    .p .bar-l { left: -14px; }
    .note { padding-left: 28px; }
  }
</style>
</head>
<body>
<div class="bar"><div class="bar-in">
  <h1 id="title"></h1>
  <div class="seg" role="radiogroup" aria-label="Which version">
    <input type="radio" name="v" id="v-was" value="was"><label for="v-was">As written</label>
    <input type="radio" name="v" id="v-now" value="now"><label for="v-now">Now</label>
  </div>
  <label class="marks"><input type="checkbox" id="marks" checked> Show changes</label>
</div></div>
<main class="desk" id="desk"></main>
<script>
const D = __DATA__;
const $ = (t, c, h) => { const e = document.createElement(t); if (c) e.className = c; if (h !== undefined) e.innerHTML = h; return e; };
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const P = n => "¶" + n;
const list = ns => ns.map(P).join(", ").replace(/, ([^,]*)$/, " and $1");

// Word-level redline between two texts.
function redline(a, b) {
  if (a === b) return esc(a);
  const tok = t => t.split(/(\s+|[.,;:](?=\s|$))/).filter(x => x !== "");
  const A = tok(a), B = tok(b);
  const m = A.length, n = B.length, L = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let i = 0, j = 0, dl = [], il = [];
  const flush = () => { if (dl.length) out.push("<del>" + esc(dl.join("")) + "</del>"); if (il.length) out.push("<ins>" + esc(il.join("")) + "</ins>"); dl = []; il = []; };
  while (i < m && j < n) {
    if (A[i] === B[j]) { flush(); out.push(esc(A[i])); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) dl.push(A[i++]); else il.push(B[j++]);
  }
  while (i < m) dl.push(A[i++]); while (j < n) il.push(B[j++]); flush();
  return out.join("").replace(/<\/del>(\s+)<ins>/g, "</del>$1<ins>").replace(/<del>(\s+)<\/del>/g, "$1");
}

function working(it, now) {
  const r = it.rule;
  if (r.simple) return now ? redline(r.was, r.now) : esc(r.was);
  return now ? redline(r.result_was, r.result_now) : esc(r.result_was);
}

function noteFor(it, now) {
  if (!now) {
    if (it.rule) return '<span class="st">Worked out</span> from ' + (list(it.rule.inputs.filter(x => x.para).map(x => x.para)) || "the figures given") + '<span class="work">' + working(it, false) + "</span>";
    if (it.source) return '<span class="st">Source</span> ' + esc(it.source);
    if (it.rests_on.length) return '<span class="st">Rests on</span> ' + list(it.rests_on);
    return "";
  }
  if (it.status === "stale") return '<span class="st del">The source no longer says this.</span> ' + esc(it.witness_detail || "") + " Do not rely on this paragraph.";
  if (it.revised && !it.rule) {
    return '<span class="st ins">Rewritten from the source</span> ' + esc(it.source || "") + (it.line_was && it.line_now ? "<q>" + redline(it.line_was, it.line_now) + "</q>" : "");
  }
  const changedInputs = it.rule ? it.rule.inputs.filter(x => x.para && (x.changed || D.items.find(y => y.n === x.para)?.revised)).map(x => x.para) : [];
  if (it.revised && it.rule) return '<span class="st ins">Re-worked</span> because ' + list(changedInputs) + (changedInputs.length === 1 ? " changed" : " changed") + '<span class="work">' + working(it, true) + "</span>";
  if (it.status === "at_risk") return '<span class="st rev">Needs your review.</span> Rests on ' + list(it.lost.length ? it.lost : it.rests_on) + ", which changed. Advice in words is not rewritten automatically.";
  if (it.rule && it.rule.rerun_same) return '<span class="st">Re-worked, same answer.</span><span class="work">' + working(it, true) + "</span>";
  return "";
}

function render(view, marks, reveal) {
  const now = view === "now";
  const desk = document.getElementById("desk");
  desk.className = "desk" + (now ? " now" : "") + (now && !marks ? " clean" : "") + (reveal ? " reveal" : "");
  desk.innerHTML = "";
  const top = $("div", "row");
  const sheet = $("article", "sheet");
  const notice = $("div", "notice");
  const c = D.counts;
  notice.innerHTML = D.changed_on
    ? "<b>A source changed after this memo was written:</b> " + esc(D.changed_sources.join(", ")) + ". " + c.rewritten + " paragraph" + (c.rewritten === 1 ? " was" : "s were") + " rewritten from the source, " + c.review + " need" + (c.review === 1 ? "s" : "") + " your review, and " + c.hold + " still hold." + (D.checked_at ? " Sources last checked at " + D.checked_at + "." : "")
    : "<b>Nothing has changed since this memo was written.</b>" + (D.checked_at ? " Every source was checked at " + D.checked_at + "." : "");
  sheet.appendChild(notice);
  const head = $("header", "head");
  head.innerHTML = '<p class="kind">Memorandum</p><dl>' +
    (D.to ? "<dt>To</dt><dd>" + esc(D.to) + "</dd>" : "") +
    (D.from ? "<dt>From</dt><dd>" + esc(D.from) + "</dd>" : "") +
    "<dt>Date</dt><dd>" + esc(D.date) + "</dd>" +
    '<dt>Re</dt><dd class="re">' + esc(D.re) + "</dd></dl>";
  sheet.appendChild(head);
  top.appendChild(sheet);
  top.appendChild($("div"));
  desk.appendChild(top);

  let section = "", i = 0;
  const body = [];
  for (const it of D.items) {
    if (it.section !== section) { section = it.section; body.push({ h: section }); }
    body.push(it);
  }
  const notes = [];
  for (const b of body) {
    if (b.h) { sheet.appendChild($("h2", "", esc(b.h))); continue; }
    const changed = now && (b.revised || b.status === "at_risk" || b.status === "stale");
    const p = $("p", "p" + (now && b.revised ? " revised" : "") + (now && (b.status === "at_risk" || b.status === "stale") ? " review" : ""));
    if (changed) p.style.setProperty("--i", String(i++));
    p.innerHTML = '<span class="bar-l"></span><span class="n">' + b.n + '</span><span class="text">' + (now ? redline(b.was, b.now) : esc(b.was)) + "</span>";
    p.id = "p" + b.n;
    sheet.appendChild(p);
    const note = $("div", "note", noteFor(b, now));
    if (changed) note.style.setProperty("--i", String(i - 1));
    notes.push([p, note]);
  }
  const sign = $("div", "sign", esc(D.from || ""));
  if (D.from) sheet.appendChild(sign);
  if (D.receipt) {
    const r = D.receipt;
    const rc = $("section", "receipt");
    rc.innerHTML = "<h3>Answer receipt " + esc(r.id) + "</h3>" +
      '<p class="q">' + esc(r.question) + "</p>" +
      "<p>" + esc(r.answer) + "</p>" +
      '<p class="meta">Issued ' + esc(r.issued) + ". It rests on " + list(r.cites) + " and the sources under them.</p>" +
      (now
        ? '<p class="verdict ' + (r.verdict === "holds" ? "ok" : "bad") + '">Checked ' + esc(r.checked) + ": " + esc(r.summary) + "</p>"
        : '<p class="verdict ok">At issue: every source it rests on said what this memo says.</p>');
    sheet.appendChild(rc);
  }
  if (D.note) sheet.appendChild($("p", "fine", esc(D.note)));

  // Margin column: absolutely placed beside each paragraph (stacked under it on narrow screens).
  const margin = top.lastChild;
  margin.style.position = "relative";
  const place = () => {
    const wide = window.matchMedia("(min-width: 1041px)").matches;
    margin.innerHTML = "";
    if (!wide) { for (const [p, note] of notes) { if (note.innerHTML) p.after(note); } return; }
    const base = margin.getBoundingClientRect().top;
    let floor = 0;
    for (const [p, note] of notes) {
      if (!note.innerHTML) continue;
      note.style.position = "absolute"; note.style.left = "0"; note.style.right = "0";
      const y = Math.max(p.getBoundingClientRect().top - base, floor);
      note.style.top = y + "px";
      margin.appendChild(note);
      floor = y + note.offsetHeight + 6;
    }
    margin.style.minHeight = floor + "px";
  };
  place();
  window.onresize = () => { clearTimeout(window.__rt); window.__rt = setTimeout(place, 80); };
}

document.getElementById("title").textContent = D.re;
const hasChanges = !!D.changed_on;
const was = document.getElementById("v-was"), nowR = document.getElementById("v-now"), marks = document.getElementById("marks");
let view = location.hash === "#now" ? "now" : "was";
if (!hasChanges) { view = "now"; was.disabled = true; marks.disabled = true; }
(view === "now" ? nowR : was).checked = true;
marks.parentElement.style.visibility = view === "now" && hasChanges ? "visible" : "hidden";
const go = reveal => { render(view, marks.checked, reveal); marks.parentElement.style.visibility = view === "now" && hasChanges ? "visible" : "hidden"; };
was.onchange = () => { view = "was"; go(false); };
nowR.onchange = () => { view = "now"; go(true); };
marks.onchange = () => go(false);
document.addEventListener("keydown", e => {
  if (e.target.tagName === "INPUT" && e.target.type !== "radio") return;
  if (e.key === "n" || e.key === "N") { if (!hasChanges) return; view = view === "now" ? "was" : "now"; (view === "now" ? nowR : was).checked = true; go(view === "now"); }
});
go(false);
</script>
</body>
</html>`;
