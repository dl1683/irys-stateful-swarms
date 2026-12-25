#!/usr/bin/env node
/**
 * Reproducible zero-LLM-cost benchmark runner for `bb_audit` and `bb_export_briefing`
 * across all 6 real example blackboards in `examples/`.
 *
 * Usage:
 *   npm run build
 *   node scripts/benchmark_audit_briefing.mjs
 *   node scripts/benchmark_audit_briefing.mjs --out ../../.sprint/benchmarks
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { normalizeBlackboard } from "../dist/normalize.js";
import { auditBlackboard } from "../dist/audit.js";
import { buildConciseBriefing, buildDocxBuffer } from "../dist/briefing.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const EXAMPLES_DIR = join(REPO_ROOT, "examples");

let outDir = null;
const outIdx = process.argv.indexOf("--out");
if (outIdx !== -1 && process.argv[outIdx + 1]) {
  outDir = resolve(process.cwd(), process.argv[outIdx + 1]);
}

function pickLatestSnapshot(swarmDir) {
  if (!existsSync(swarmDir)) return null;
  const files = readdirSync(swarmDir)
    .filter(f => f.startsWith("blackboard_iter_") && f.endsWith(".json"))
    .sort((a, b) => {
      const ia = parseInt(a.match(/blackboard_iter_(\d+)/)?.[1] || "0", 10);
      const ib = parseInt(b.match(/blackboard_iter_(\d+)/)?.[1] || "0", 10);
      if (ia !== ib) return ia - ib;
      return a.localeCompare(b);
    });
  if (files.length === 0) return null;
  const finals = files.filter(f => f.includes("_final"));
  return finals.length > 0 ? finals[finals.length - 1] : files[files.length - 1];
}

function main() {
  const dirs = readdirSync(EXAMPLES_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();

  const rows = [];
  let totalEntries = 0;
  let totalSignals = 0;
  let totalDocs = 0;
  let totalEntityVars = 0;
  let totalProvGaps = 0;
  let totalAuditMs = 0;
  let totalSourceWords = 0;
  let totalBriefWords = 0;

  for (const name of dirs) {
    const swarmDir = join(EXAMPLES_DIR, name, "swarm");
    const snap = pickLatestSnapshot(swarmDir);
    if (!snap) continue;

    const raw = JSON.parse(readFileSync(join(swarmDir, snap), "utf8"));
    const bb = normalizeBlackboard(raw, name);

    const audit = auditBlackboard(bb, { maxPerCategory: 0 });
    const briefing = buildConciseBriefing(bb, { maxWords: 500, maxBullets: 12, includeAudit: true });
    const docx = buildDocxBuffer(briefing);

    totalEntries += bb.entries.length;
    totalSignals += bb.signals.length;
    totalDocs += bb.documents.length;
    totalEntityVars += audit.summary.by_category.entity_variance;
    totalProvGaps += audit.summary.by_category.provenance_gap;
    totalAuditMs += audit.runtime_ms;
    totalSourceWords += briefing.source_word_count;
    totalBriefWords += briefing.briefing_word_count;

    rows.push({
      example: name,
      snapshot: snap,
      entries: bb.entries.length,
      signals: bb.signals.length,
      documents: bb.documents.length,
      audit: {
        runtime_ms: audit.runtime_ms,
        pass_gate: audit.pass_gate,
        errors: audit.summary.errors,
        warnings: audit.summary.warnings,
        info: audit.summary.info,
        by_category: audit.summary.by_category,
        top_entity_variances: audit.findings
          .filter(f => f.category === "entity_variance")
          .slice(0, 5)
          .map(f => ({ severity: f.severity, variants: f.variants, similarity: f.similarity })),
      },
      briefing: {
        source_words: briefing.source_word_count,
        briefing_words: briefing.briefing_word_count,
        compression_ratio: briefing.compression_ratio,
        reduction_pct: briefing.reduction_pct,
        docx_bytes: docx.length,
        runtime_ms: briefing.runtime_ms,
      },
    });
  }

  const pooledCompression = totalBriefWords > 0 ? Number((totalSourceWords / totalBriefWords).toFixed(2)) : 1;
  const pooledReduction =
    totalSourceWords > 0 ? Number((((totalSourceWords - totalBriefWords) / totalSourceWords) * 100).toFixed(2)) : 0;

  const summary = {
    generated_at: new Date().toISOString(),
    node_version: process.version,
    llm_cost_usd: 0,
    totals: {
      examples: rows.length,
      entries: totalEntries,
      signals: totalSignals,
      documents: totalDocs,
      entity_variances_caught: totalEntityVars,
      provenance_gaps_flagged: totalProvGaps,
      total_audit_runtime_ms: Number(totalAuditMs.toFixed(2)),
      pooled_source_words: totalSourceWords,
      pooled_briefing_words: totalBriefWords,
      pooled_compression_ratio: pooledCompression,
      pooled_reduction_pct: pooledReduction,
    },
    examples: rows,
  };

  const mdLines = [
    "# Deterministic `bb_audit` & `bb_export_briefing` Benchmark Report",
    "",
    `Generated: \`${summary.generated_at}\` · Node \`${summary.node_version}\` · LLM API Cost: **$0.00** (zero-dependency TypeScript)`,
    "",
    "## Summary Across All 6 Repository Examples",
    "",
    "| Metric | Measured Value |",
    "|---|---:|",
    `| Examples evaluated | ${summary.totals.examples} |`,
    `| Total blackboard entries | ${summary.totals.entries.toLocaleString("en-US")} |`,
    `| Total signals | ${summary.totals.signals.toLocaleString("en-US")} |`,
    `| Total source documents | ${summary.totals.documents} |`,
    `| Entity variances caught | **${summary.totals.entity_variances_caught}** |`,
    `| Provenance gaps flagged (uncapped) | ${summary.totals.provenance_gaps_flagged.toLocaleString("en-US")} |`,
    `| Total \`bb_audit\` runtime (all 6 combined) | **${summary.totals.total_audit_runtime_ms} ms** |`,
    `| Pooled briefing compression (500-word cap) | **${summary.totals.pooled_compression_ratio}x** (${summary.totals.pooled_reduction_pct}% shorter) |`,
    `| Total source → briefing words | ${summary.totals.pooled_source_words.toLocaleString("en-US")} → ${summary.totals.pooled_briefing_words.toLocaleString("en-US")} |`,
    "",
    "## `bb_audit` Results (Uncapped Exact Counts)",
    "",
    "| Example | Entries | Entity Var | Prov Gaps | Broken Refs | Orphan Sigs | Errors | Warnings | Audit ms |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...rows.map(r =>
      `| \`${r.example}\` | ${r.entries.toLocaleString("en-US")} | ${r.audit.by_category.entity_variance} | ${r.audit.by_category.provenance_gap} | ${r.audit.by_category.broken_reference} | ${r.audit.by_category.orphaned_signal} | ${r.audit.errors} | ${r.audit.warnings} | ${r.audit.runtime_ms} |`
    ),
    "",
    "## Concise Briefing & `.docx` Export (500-Word Budget)",
    "",
    "| Example | Source Words | Briefing Words | Compression | Reduction | `.docx` Size |",
    "|---|---:|---:|---:|---:|---:|",
    ...rows.map(r =>
      `| \`${r.example}\` | ${r.briefing.source_words.toLocaleString("en-US")} | ${r.briefing.briefing_words} | **${r.briefing.compression_ratio}x** | ${r.briefing.reduction_pct}% | ${(r.briefing.docx_bytes / 1024).toFixed(1)} KB |`
    ),
    "",
    "## Flagged Entity Variances (Up to 5 per Example)",
    "",
  ];

  for (const r of rows) {
    if (!r.audit.top_entity_variances.length) continue;
    mdLines.push(`### \`${r.example}\``);
    for (const v of r.audit.top_entity_variances) {
      mdLines.push(`- **[${v.severity}]** \`${v.variants?.[0]}\` vs \`${v.variants?.[1]}\` (sim=\`${v.similarity}\`)`);
    }
    mdLines.push("");
  }

  const md = mdLines.join("\n").trim() + "\n";
  console.log(md);

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "benchmark_summary.json"), JSON.stringify(summary, null, 2), "utf8");
    writeFileSync(join(outDir, "benchmark_report.md"), md, "utf8");
    console.error(`\nSaved: ${join(outDir, "benchmark_summary.json")}`);
    console.error(`Saved: ${join(outDir, "benchmark_report.md")}`);
  }
}

main();
