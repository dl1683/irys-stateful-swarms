import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { normalizeBlackboard } from "../dist/normalize.js";
import { auditBlackboard, writeAuditFindingsToBb } from "../dist/audit.js";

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

console.log("=== bb_audit Deterministic Unit + Real-Data Tests ===\n");

// ── 1. Clean Blackboard Passes Gate ───────────────────────────────────
console.log("Suite 1: Clean synthetic blackboard");
const cleanBb = normalizeBlackboard({
  id: "clean",
  task: "Verify clean state",
  iteration: 1,
  documents: [{ id: "doc_1", name: "master.docx", text: "Acme Corp agreement.", sections: ["Sec 1"], sections_read: ["Sec 1"], read_status: "fully_read" }],
  entries: [
    {
      id: "e1",
      type: "observation",
      label: "Loan amount",
      content: "Facility provided to Acme Corporation totals $5,000,000.",
      source: { document: "doc_1", section: "Sec 1", evidence: "totals $5,000,000" },
      confidence: 0.95,
      status: "active",
      iteration: 0,
    },
    {
      id: "e2",
      type: "analysis",
      label: "Facility summary",
      content: "Acme Corporation facility carries standard covenants.",
      source: { document: "doc_1", section: "Sec 1", evidence: "standard covenants" },
      confidence: 0.9,
      status: "active",
      iteration: 1,
      supports_entries: ["e1"],
    },
  ],
  signals: [],
});
const cleanReport = auditBlackboard(cleanBb);
check("Clean blackboard passes gate", cleanReport.pass_gate === true);
check("Clean blackboard has 0 errors", cleanReport.summary.errors === 0);
check("Clean blackboard has 0 findings", cleanReport.summary.total_findings === 0, JSON.stringify(cleanReport.findings));

// ── 2. Synthetic Fault Injection ──────────────────────────────────────
console.log("\nSuite 2: Synthetic fault detection + idempotent write_back");
const faultBb = normalizeBlackboard({
  id: "faulty",
  task: "Catch injected faults",
  iteration: 2,
  documents: [
    { id: "doc_1", name: "a.docx", read_status: "fully_read" },
    { id: "doc_2", name: "b.docx", read_status: "fully_read" },
  ],
  entries: [
    {
      id: "e1",
      type: "observation",
      content: "Borrower: Meridian Logistics, Inc. pledged fleet collateral.",
      source: { document: "doc_1", section: "Sec 1", evidence: "Meridian Logistics, Inc." },
      confidence: 0.9,
      status: "active",
    },
    {
      id: "e2",
      type: "observation",
      content: "Guarantor listed as Meridian Logistics with no suffix.",
      source: { document: "doc_2", section: "Sec 2", evidence: "Meridian Logistics" },
      confidence: 0.85,
      status: "active",
    },
    {
      id: "e3",
      type: "observation",
      content: "Beneficiary payment routed to Northstar Petrochem Trading LLC.",
      source: { document: "doc_1", section: "Sec 3", evidence: "Northstar Petrochem" },
      confidence: 0.8,
      status: "active",
    },
    {
      id: "e4",
      type: "observation",
      content: "Wire instruction names Northstar Petrochemical Trading LLC.",
      source: { document: "doc_2", section: "Sec 4", evidence: "Northstar Petrochemical" },
      confidence: 0.8,
      status: "active",
    },
    {
      id: "e5",
      type: "observation",
      content: "Unattributed margin increase of 150 bps.",
      source: null,
      confidence: 0.4,
      status: "active",
    },
    {
      id: "e6",
      type: "analysis",
      content: "Margin escalation creates covenant risk based on e5 and missing e99.",
      source: { document: "doc_1", section: "Sec 5", evidence: "covenant risk" },
      confidence: 0.75,
      status: "active",
      supports_entries: ["e5", "e99"],
    },
    {
      id: "e7",
      type: "observation",
      content: "Maturity extension fee equals 25 basis points payable upon closing election.",
      source: { document: "doc_2", section: "Sec 6", evidence: "25 basis points" },
      confidence: 0.9,
      status: "active",
    },
  ],
  signals: [
    {
      id: "s1",
      type: "question",
      content: "What is the maturity extension fee payable upon closing election?",
      origin_entry: "e1",
      priority: "critical",
      status: "open",
      addressed_by: null,
    },
  ],
});

const faultReport = auditBlackboard(faultBb);
check("Faulty blackboard fails gate", faultReport.pass_gate === false);
check(
  "Catches Meridian suffix mismatch",
  faultReport.findings.some(f => f.category === "entity_variance" && f.variants?.some(v => v.includes("Meridian Logistics, Inc")) && f.variants?.some(v => v === "Meridian Logistics")),
  JSON.stringify(faultReport.findings.filter(f => f.category === "entity_variance")),
);
check(
  "Catches Northstar Petrochem vs Petrochemical",
  faultReport.findings.some(f => f.category === "entity_variance" && f.variants?.some(v => v.includes("Petrochem Trading")) && f.variants?.some(v => v.includes("Petrochemical Trading"))),
);
check(
  "Catches missing provenance on e5",
  faultReport.findings.some(f => f.category === "provenance_gap" && f.entry_ids.includes("e5") && f.severity === "error"),
);
check(
  "Catches dangling reference e6 -> e99",
  faultReport.findings.some(f => f.category === "broken_reference" && f.title.includes("e99")),
);
check(
  "Catches low-confidence support e6 -> e5",
  faultReport.findings.some(f => f.category === "broken_reference" && f.title.includes("low-confidence") && f.entry_ids.includes("e5")),
);
check(
  "Catches orphaned critical signal s1 matching e7",
  faultReport.findings.some(f => f.category === "orphaned_signal" && f.signal_ids.includes("s1") && f.entry_ids.includes("e7")),
);

// Determinism check (excluding runtime_ms)
const faultReport2 = auditBlackboard(faultBb);
check(
  "Audit output is 100% deterministic",
  JSON.stringify(faultReport.findings) === JSON.stringify(faultReport2.findings),
);

// Idempotent write-back
const wb1 = writeAuditFindingsToBb(faultBb, faultReport);
const wb2 = writeAuditFindingsToBb(faultBb, faultReport);
check("write_back adds entries & signals", wb1.addedEntries.length > 0 && wb1.addedSignals.length > 0);
check("write_back is idempotent on repeat call", wb2.addedEntries.length === 0 && wb2.addedSignals.length === 0);

// ── 3. Real Harvey LAB Near-Miss: extract-transaction-entity-details ──
console.log("\nSuite 3: Real example — extract-transaction-entity-details (80/85 near-miss)");
const txRaw = JSON.parse(
  readFileSync(join(REPO_ROOT, "examples/extract-transaction-entity-details/swarm/blackboard_iter_12_final.json"), "utf8"),
);
const txBb = normalizeBlackboard(txRaw, "extract-transaction-entity-details");
const txReport = auditBlackboard(txBb);
console.log(`  runtime_ms=${txReport.runtime_ms}ms | findings=${txReport.summary.total_findings} (err=${txReport.summary.errors}, warn=${txReport.summary.warnings}, info=${txReport.summary.info})`);
console.log("  by_category:", JSON.stringify(txReport.summary.by_category));
for (const f of txReport.findings.filter(x => x.category === "entity_variance").slice(0, 8)) {
  console.log(`    [${f.severity}] ${f.title} (sim=${f.similarity})`);
}

check("tx example runs in <100ms", txReport.runtime_ms < 100, `actual=${txReport.runtime_ms}ms`);
check(
  "tx example catches Zenith Petrochem vs Zenith Petrochemical",
  txReport.findings.some(f => {
    if (f.category !== "entity_variance" || !f.variants) return false;
    const joined = f.variants.join(" || ").toLowerCase();
    return joined.includes("zenith petrochem ") && joined.includes("zenith petrochemical ");
  }),
  JSON.stringify(txReport.findings.filter(f => f.category === "entity_variance")),
);

// ── 4. Real Harvey LAB Near-Miss: extract-lien-and-debt-information ───
console.log("\nSuite 4: Real example — extract-lien-and-debt-information (54/59 near-miss)");
const lienRaw = JSON.parse(
  readFileSync(join(REPO_ROOT, "examples/extract-lien-and-debt-information/swarm/blackboard_iter_12_final.json"), "utf8"),
);
const lienBb = normalizeBlackboard(lienRaw, "extract-lien-and-debt-information");
const lienReport = auditBlackboard(lienBb);
console.log(`  runtime_ms=${lienReport.runtime_ms}ms | findings=${lienReport.summary.total_findings} (err=${lienReport.summary.errors}, warn=${lienReport.summary.warnings}, info=${lienReport.summary.info})`);
console.log("  by_category:", JSON.stringify(lienReport.summary.by_category));
for (const f of lienReport.findings.filter(x => x.category === "entity_variance").slice(0, 8)) {
  console.log(`    [${f.severity}] ${f.title} (sim=${f.similarity})`);
}

check("lien example runs in <100ms", lienReport.runtime_ms < 100, `actual=${lienReport.runtime_ms}ms`);
check(
  "lien example catches Pinnacle Industrial Solutions, Inc. vs Pinnacle Industrial Solutions",
  lienReport.findings.some(f => {
    if (f.category !== "entity_variance" || !f.variants) return false;
    const a = f.variants[0].toLowerCase().replace(/[.,]/g, "").trim();
    const b = f.variants[1].toLowerCase().replace(/[.,]/g, "").trim();
    const pair = [a, b].sort();
    return pair[0] === "pinnacle industrial solutions" && pair[1] === "pinnacle industrial solutions inc";
  }),
  JSON.stringify(lienReport.findings.filter(f => f.category === "entity_variance")),
);

// Summary counts stay uncapped even when findings[] is capped
const cappedLien = auditBlackboard(lienBb, { maxPerCategory: 2 });
check(
  "summary counts stay exact when maxPerCategory caps findings[]",
  cappedLien.summary.by_category.provenance_gap === lienReport.summary.by_category.provenance_gap &&
    cappedLien.findings.filter(f => f.category === "provenance_gap").length === 2,
);

console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
