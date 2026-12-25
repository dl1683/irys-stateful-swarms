import { mkdirSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { loadTimelineDirectory } from "../dist/timeline.js";
import { renderBlackboardExportHtml } from "../dist/render/html.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");

let pass = 0;
let fail = 0;

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  PASS: ${label}`);
    pass++;
  } else {
    console.log(`  FAIL: ${label}${detail ? ` — ${detail}` : ""}`);
    fail++;
  }
}

console.log("=== bb_export_timeline & Briefing Export Tests ===\n");

const swarmDir = join(REPO_ROOT, "examples/compare-credit-agreement-to-commitment-letter/swarm");
const dataset = loadTimelineDirectory(swarmDir, "compare-credit-agreement-to-commitment-letter");

check("Scans all 30 snapshots", dataset.snapshot_files_scanned === 30, `got ${dataset.snapshot_files_scanned}`);
check("Selects 13 canonical iterations (0..12)", dataset.frames.length === 13, `got ${dataset.frames.length}`);
check("Iter 0 starts with 7 entries", dataset.frames[0].entries_total === 7 && dataset.frames[0].label === "seed");
check("Iter 12 ends with 2,400 entries", dataset.frames[12].entries_total === 2400 && dataset.frames[12].label === "final");
check("Iter 12 has 127 signals addressed", dataset.frames[12].signals_addressed === 127);
check("Iter 5 shows 2,203 entries", dataset.frames[5].entries_total === 2203);
check("Frames include audit_warnings & gaps_delta", typeof dataset.frames[12].audit_warnings === "number" && typeof dataset.frames[12].gaps_delta === "number");
check("Deltas sum cleanly (0->12)", dataset.frames[12].entries_total > dataset.frames[0].entries_total && dataset.frames[1].entries_delta === 2120);

const { html, counts } = renderBlackboardExportHtml(dataset.finalBlackboard, { timeline: dataset.frames });
check("Rendered HTML has 2,400 nodes", counts.nodes === 2400);
check("Embeds bb-timeline JSON with 13 frames", (() => {
  const m = html.match(/<script id="bb-timeline" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return false;
  const arr = JSON.parse(m[1]);
  return Array.isArray(arr) && arr.length === 13;
})());
check("Includes MD and Word briefing export buttons", html.includes('id="briefMdBtn"') && html.includes('id="briefDocBtn"'));
check("Includes playSpeedBtn and iterDeltaBar", html.includes('id="playSpeedBtn"') && html.includes('id="iterDeltaBar"'));

// JS syntax verification on inline script block
let syntaxOk = true;
let syntaxErr = "";
try {
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  if (blocks.length === 0) throw new Error("No inline script block");
  for (const b of blocks) new Function(b[1]);
} catch (err) {
  syntaxOk = false;
  syntaxErr = String(err);
}
check("Inline JS parses cleanly with zero syntax errors", syntaxOk, syntaxErr);

// Save live timeline export to .sprint/exports/
const outDir = join(REPO_ROOT, ".sprint/exports");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, "compare-credit-agreement-timeline.html");
writeFileSync(outPath, html, "utf8");
console.log(`\n  Saved timeline export: ${outPath} (${(html.length / 1024).toFixed(1)} KB)`);

console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
