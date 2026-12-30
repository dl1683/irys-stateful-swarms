// Every bb_audit number in the PR, reproduced from Irys's own published runs (examples/):
// final blackboard vs final deliverable (.docx + .xlsx). Zero LLM calls, no keys.
// Usage: npm run build && node test/bench_near_miss.mjs
import { readFileSync, readdirSync, existsSync } from "fs";
import { join, dirname } from "path";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const DIST = process.env.BB_DIST || join(here, "..", "dist");
const EXAMPLES = join(here, "..", "..", "..", "examples");
const { auditDraft, auditUnbacked, unflaggedVariants } = await import(join(DIST, "logic.js"));
const K = 5;

// Failed criteria (scores.json) whose fact IS on the blackboard and decidable lexically.
// Hand-labelled; the other 10 failed criteria were never extracted or need semantic judgement.
const LABELS = {
  "compare-merger-remedies": {
    "C-005": x => x.d && /technology transfer/i.test(x.d.missing.join("|")),            // e3505: tech transfer within 2 years
    "C-033": x => x.d && /10891/.test(x.d.content) && /\b(8\+4|4) months/.test(x.d.missing.join("|")), // M.10891 8+4 months
  },
  "extract-lien-and-debt-information": { "C-012": x => x.v && /Pinnacle Industrial Solutions/.test(x.v.a + x.v.b) },
  "extract-transaction-entity-details": {
    "C-022": x => x.d && /Boulevard Royal|L-2449/.test(x.d.missing.join("|")),         // e150: Petrov address
    "C-067": x => x.v && /Zenith Petrochem/.test(x.v.a + x.v.b),                       // Petrochem vs Petrochemical
  },
};
// Hand audit of the two all-pass controls' top 5 (true = material fact the memo omits).
const CONTROL_TOP5 = {
  "compare-credit-agreement-to-commitment-letter": { e854: "true", e864: "true", e804: "true", e805: "true", e806: "true" },
  "draft-safe-agreement": { e86: "borderline", e2300: "borderline", e237: "borderline", e2311: "benign", e97: "benign", e176: "benign" },
};

// Hand labels for every unbacked flag (test/fixtures/unbacked_labels.json). The bench fails if the
// shipped audit flags a token that has no label, so precision can't drift silently.
const UNBACKED = JSON.parse(readFileSync(join(here, "fixtures", "unbacked_labels.json"), "utf-8"));

const text = f => execFileSync("unzip", ["-p", f, f.endsWith(".docx") ? "word/document.xml" : "xl/worksheets/*.xml"], { maxBuffer: 1 << 28 })
  .toString().replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&");
function load(name) {
  const ex = join(EXAMPLES, name), sw = join(ex, "swarm");
  const f = ["blackboard_iter_12_final.json", "blackboard_iter_12_supervisor_approved_0.json"].find(f => existsSync(join(sw, f)));
  const raw = JSON.parse(readFileSync(join(sw, f), "utf-8"));
  // Irys entry schema → blackboard-mcp schema (supports/contradicts/supersedes → *_entries).
  const bb = { entries: raw.entries.map(e => ({ ...e, status: e.status || "active", label: e.label || "",
    supports_entries: e.supports || [], contradicts_entries: e.contradicts || [], supersedes_entries: e.supersedes || [] })),
    signals: raw.signals || [], documents: [] };
  const outs = existsSync(join(ex, "output")) ? readdirSync(join(ex, "output")).filter(f => /\.(docx|xlsx)$/.test(f)).map(f => join(ex, "output", f)) : [join(ex, "output.docx")];
  const scores = existsSync(join(ex, "scores.json")) ? JSON.parse(readFileSync(join(ex, "scores.json"), "utf-8")) : null;
  return { bb, report: outs.map(text).join("\n"), scores };
}

const names = readdirSync(EXAMPLES).filter(n => existsSync(join(EXAMPLES, n, "swarm"))).sort();
let hit = 0, total = 0, figTrue = 0, figAll = 0, citeAll = 0, citeTrue = 0, citeCtl = 0;
const rows = [];
for (const name of names) {
  const { bb, report, scores } = load(name);
  const variants = unflaggedVariants(bb, report);
  const all = auditDraft(bb, report, 0.8, Infinity);
  const queue = [...variants.map(v => ({ v })), ...all.dropped.map(d => ({ d }))]; // what bb_audit lists: variants, then ranked drops
  const u = auditUnbacked(bb, report);
  const lab = UNBACKED[name] || {};
  const unlabelled = [...u.unbackedFigures, ...u.unbackedCitations].map(f => f.raw).filter(t => !(t in lab));
  if (unlabelled.length) { console.error(`UNLABELLED flags in ${name}: ${unlabelled.join(", ")} — label them in test/fixtures/unbacked_labels.json`); process.exitCode = 1; }
  const benign = new Set(Object.keys(lab).filter(t => lab[t] === "benign"));
  figAll += u.unbackedFigures.length; figTrue += u.unbackedFigures.filter(f => lab[f.raw] === "real").length;
  citeAll += u.unbackedCitations.length; citeTrue += u.unbackedCitations.filter(c => lab[c.raw] === "real").length; if (scores?.all_pass) citeCtl += u.unbackedCitations.length;
  const tag = !scores ? "unscored" : scores.all_pass ? "CONTROL (all-pass)" : "failing";
  console.log(`\n${name}  [${tag}${scores ? ` ${scores.n_passed}/${scores.n_criteria}` : ""}]`);
  console.log(`  omission queue: ${queue.length} flags (${variants.length} name variants + ${all.dropped_total} dropped facts of ${all.checked} checked)`);
  for (const [id, match] of Object.entries(LABELS[name] || {})) {
    total++;
    const r = queue.findIndex(match) + 1;
    if (r && r <= K) hit++;
    console.log(`  ${id} ${r && r <= K ? `CAUGHT at rank ${r}` : r ? `rank ${r} (outside top ${K})` : "missed"}`);
  }
  if (CONTROL_TOP5[name]) {
    const top = queue.slice(0, K).map(x => x.v ? `variant:${x.v.a}≠${x.v.b}` : `${x.d.entry_id}(${CONTROL_TOP5[name][x.d.entry_id] || "unlabelled"})`);
    console.log(`  top ${K}: ${top.join(" ")}`);
  }
  console.log(`  unbacked: ${u.unbackedCitations.length} citations [${u.unbackedCitations.map(c => c.raw).join(", ")}] · ${u.unbackedFigures.length} figures (${u.unbackedFigures.filter(f => benign.has(f.raw)).length} hand-labelled benign) · ${u.suppressedDerived.length} derived (not flagged)`);
  console.log(`  variant pairs: ${variants.length}${variants.map(v => `  "${v.a}" ≠ "${v.b}"`).join("")}`);
  rows.push({ name, tag, cites: u.unbackedCitations.length, figs: u.unbackedFigures.length, variants: variants.length, flags: queue.length });
}

console.log(`\n── summary ──`);
console.log(`omission queue recall@${K}: ${hit}/${total} lexically decidable failed criteria`);
console.log(`unbacked citations: ${citeTrue}/${citeAll} flagged hand-judged unsupported (absent from every board snapshot); ${citeCtl} on the all-pass controls`);
console.log(`unbacked figures: ${figTrue}/${figAll} flagged figures hand-judged unsupported by the board (precision)`);
for (const r of rows) console.log(`  ${r.name.padEnd(46)} ${r.tag.padEnd(19)} flags ${String(r.flags).padEnd(5)} unbacked cites ${String(r.cites).padEnd(3)} figs ${String(r.figs).padEnd(3)} variants ${r.variants}`);
