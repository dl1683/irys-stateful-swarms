import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { normalizeBlackboard } from "../dist/normalize.js";
import { buildConciseBriefing, buildDocxBuffer } from "../dist/briefing.js";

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

console.log("=== bb_export_briefing & OOXML .docx Tests ===\n");

const outDir = join(REPO_ROOT, ".sprint/exports");
mkdirSync(outDir, { recursive: true });

for (const ex of [
  "extract-lien-and-debt-information",
  "extract-transaction-entity-details",
  "compare-credit-agreement-to-commitment-letter",
]) {
  const raw = JSON.parse(
    readFileSync(join(REPO_ROOT, "examples", ex, "swarm", "blackboard_iter_12_final.json"), "utf8"),
  );
  const bb = normalizeBlackboard(raw, ex);
  const b = buildConciseBriefing(bb, { maxWords: 500, maxBullets: 12, includeAudit: true });
  const docx = buildDocxBuffer(b);

  console.log(
    `  ${ex.padEnd(46)} src=${String(b.source_word_count).padStart(6)}w -> out=${String(b.briefing_word_count).padStart(3)}w (${b.compression_ratio}x, -${b.reduction_pct}%) | docx=${(docx.length / 1024).toFixed(1)}KB | ${b.runtime_ms}ms`,
  );

  check(`${ex}: respects <=500 word budget`, b.briefing_word_count <= 500, `got ${b.briefing_word_count}`);
  check(`${ex}: achieves meaningful compression (>5x)`, b.compression_ratio > 5, `got ${b.compression_ratio}x`);
  check(`${ex}: includes source citations`, b.key_findings.length > 0 && b.key_findings[0].citation.length > 2);
  check(`${ex}: .docx starts with PK ZIP header`, docx.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])));
  check(`${ex}: .docx is compact (>1KB)`, docx.length > 1024);

  if (ex === "extract-lien-and-debt-information") {
    check("lien briefing surfaces Pinnacle discrepancy", b.markdown.includes("Pinnacle Industrial"));
  }
  if (ex === "extract-transaction-entity-details") {
    check("tx briefing surfaces Zenith discrepancy", b.markdown.includes("Zenith Petro"));
  }

  writeFileSync(join(outDir, `${ex}-briefing.md`), b.markdown, "utf8");
  writeFileSync(join(outDir, `${ex}-briefing.docx`), docx);
}

// Strict tight budget check (200 words)
const lienRaw = JSON.parse(
  readFileSync(join(REPO_ROOT, "examples/extract-lien-and-debt-information/swarm/blackboard_iter_12_final.json"), "utf8"),
);
const tight = buildConciseBriefing(normalizeBlackboard(lienRaw, "lien"), { maxWords: 200, maxBullets: 5 });
check("tight 200-word budget enforced", tight.briefing_word_count <= 200, `got ${tight.briefing_word_count}`);

console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
