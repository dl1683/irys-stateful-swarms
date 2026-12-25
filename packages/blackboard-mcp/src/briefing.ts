import { deflateRawSync } from "zlib";
import type { Blackboard, Entry } from "./types.js";
import { auditBlackboard, type AuditFinding, type AuditReport } from "./audit.js";

// ── Public Types ──────────────────────────────────────────────────────

export interface BriefingOptions {
  /** Maximum word budget for the distilled executive briefing (default: 500). */
  maxWords?: number;
  /** Maximum finding bullets included in Key Findings (default: 12). */
  maxBullets?: number;
  /** Include deterministic bb_audit discrepancy summary (default: true). */
  includeAudit?: boolean;
}

export interface BriefingBullet {
  entry_id: string;
  type: Entry["type"];
  confidence: number;
  text: string;
  citation: string;
}

export interface ConciseBriefing {
  blackboard_id: string;
  task: string;
  iteration: number;
  pass_gate: boolean;
  runtime_ms: number;
  source_word_count: number;
  briefing_word_count: number;
  compression_ratio: number;
  reduction_pct: number;
  total_entries: number;
  total_signals: number;
  total_documents: number;
  audit_summary: AuditReport["summary"];
  key_findings: BriefingBullet[];
  audit_flags: AuditFinding[];
  disputed_items: BriefingBullet[];
  open_risks: string[];
  markdown: string;
}

// ── Text & Budget Helpers ─────────────────────────────────────────────

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

function trimWords(text: string, maxW: number): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  if (words.length <= maxW) return words.join(" ");
  return words.slice(0, maxW).join(" ").replace(/[.,;:]+$/, "") + "…";
}

function formatCitation(e: Entry, docNameById: Map<string, string>): string {
  if (!e.source?.document) return e.id;
  const docLabel = docNameById.get(e.source.document) || e.source.document;
  const parts = [e.id, docLabel];
  if (e.source.section) parts.push(trimWords(e.source.section, 6));
  return parts.join(" · ");
}

function xmlEsc(s: string): string {
  return String(s ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// ── Distiller ─────────────────────────────────────────────────────────

/**
 * Deterministically distill a verbose blackboard into a tight, source-cited
 * executive briefing obeying strict word/bullet budgets (zero LLM calls).
 * Directly addresses verbose formatting penalties (e.g., 46.7% DELTA Form score).
 */
export function buildConciseBriefing(
  bb: Blackboard,
  options: BriefingOptions = {},
): ConciseBriefing {
  const t0 = performance.now();
  const maxWords = Math.max(120, options.maxWords ?? 500);
  const maxBullets = Math.max(3, options.maxBullets ?? 12);
  const includeAudit = options.includeAudit ?? true;

  const audit = auditBlackboard(bb, { maxPerCategory: 0 });
  const docNameById = new Map<string, string>();
  for (const d of bb.documents) docNameById.set(d.id, d.name);

  // Measure total words across all active/disputed entries (the raw verbose state)
  const sourceWordCount = bb.entries.reduce(
    (sum, e) => sum + countWords(e.content) + countWords(e.source?.evidence || ""),
    0,
  );

  // Compute support in-degree for ranking high-value findings
  const supportInDegree = new Map<string, number>();
  for (const e of bb.entries) {
    for (const tid of e.supports_entries) {
      supportInDegree.set(tid, (supportInDegree.get(tid) || 0) + 1);
    }
  }

  // Rank verified high-confidence findings (prefer analyses/calculations backed by sources)
  const typeBoost: Record<Entry["type"], number> = {
    analysis: 0.35,
    calculation: 0.30,
    contradiction: 0.25,
    strategy: 0.10,
    observation: 0.15,
    gap: -0.20,
  };

  const candidates = bb.entries
    .filter(e => e.status === "active" && e.type !== "gap" && e.confidence >= 0.6 && e.content.trim().length > 0)
    .map(e => ({
      entry: e,
      score:
        e.confidence +
        (typeBoost[e.type] ?? 0) +
        Math.min(0.4, (supportInDegree.get(e.id) || 0) * 0.1) +
        (e.source?.document ? 0.15 : 0) +
        (e.source?.evidence ? 0.08 : 0),
    }))
    .sort((a, b) => b.score - a.score || b.entry.confidence - a.entry.confidence);

  // Deduplicate near-identical snippets by normalized first 6 words
  const seenPrefixes = new Set<string>();
  const keyFindings: BriefingBullet[] = [];
  for (const { entry } of candidates) {
    if (keyFindings.length >= maxBullets) break;
    const prefix = entry.content.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).slice(0, 6).join(" ");
    if (prefix && seenPrefixes.has(prefix)) continue;
    seenPrefixes.add(prefix);
    keyFindings.push({
      entry_id: entry.id,
      type: entry.type,
      confidence: entry.confidence,
      text: trimWords(entry.content, 24),
      citation: formatCitation(entry, docNameById),
    });
  }

  // Disputed entries (concise, up to 4)
  const disputedItems: BriefingBullet[] = bb.entries
    .filter(e => e.status === "disputed" && e.content.trim().length > 0)
    .slice(0, 4)
    .map(e => ({
      entry_id: e.id,
      type: e.type,
      confidence: e.confidence,
      text: trimWords(e.content, 20),
      citation: formatCitation(e, docNameById),
    }));

  // Priority bb_audit flags: entity variances + errors (up to 6)
  const auditFlags: AuditFinding[] = includeAudit
    ? audit.findings
        .filter(f => f.severity === "error" || f.category === "entity_variance")
        .slice(0, 6)
    : [];

  // Open high/critical signals (up to 4)
  const openRisks: string[] = bb.signals
    .filter(s => s.status === "open" && (s.priority === "critical" || s.priority === "high"))
    .slice(0, 4)
    .map(s => `[${s.id} · ${s.priority}] ${trimWords(s.content, 18)}`);

  // Enforce strict word budget by trimming trailing bullets from lowest-priority sections
  const renderMd = (
    kf: BriefingBullet[],
    af: AuditFinding[],
    di: BriefingBullet[],
    or: string[],
  ): string => {
    const lines: string[] = [
      `# Executive Briefing: ${trimWords(bb.task || bb.id, 18)}`,
      "",
      `> **Board:** \`${bb.id}\` · **Iter:** ${bb.iteration} · **State:** ${bb.entries.length} entries, ${bb.signals.length} signals, ${bb.documents.length} sources · **Audit Gate:** ${audit.pass_gate ? "PASS" : "FAIL"} (${audit.summary.errors} errors, ${audit.summary.by_category.entity_variance} entity vars, ${audit.summary.by_category.provenance_gap} prov gaps)`,
      "",
    ];
    if (kf.length > 0) {
      lines.push("## Key Verified Findings", "");
      for (const b of kf) {
        lines.push(`- **${b.type.toUpperCase()}** (${Math.round(b.confidence * 100)}%): ${b.text} *(${b.citation})*`);
      }
      lines.push("");
    }
    if (af.length > 0) {
      lines.push("## Audit Discrepancies (`bb_audit`)", "");
      for (const f of af) {
        lines.push(`- **[${f.severity.toUpperCase()}]** ${trimWords(f.title, 20)} *(${f.entry_ids.slice(0, 3).join(", ")})*`);
      }
      lines.push("");
    }
    if (di.length > 0) {
      lines.push("## Disputed Claims", "");
      for (const d of di) {
        lines.push(`- ${d.text} *(${d.citation})*`);
      }
      lines.push("");
    }
    if (or.length > 0) {
      lines.push("## Open High-Priority Signals", "");
      for (const r of or) lines.push(`- ${r}`);
      lines.push("");
    }
    return lines.join("\n").trim() + "\n";
  };

  let kf = [...keyFindings];
  let af = [...auditFlags];
  let di = [...disputedItems];
  let or = [...openRisks];
  let markdown = renderMd(kf, af, di, or);

  while (countWords(markdown) > maxWords && (or.length > 1 || di.length > 1 || af.length > 2 || kf.length > 3)) {
    if (or.length > 1) or.pop();
    else if (di.length > 1) di.pop();
    else if (kf.length > 3) kf.pop();
    else if (af.length > 2) af.pop();
    markdown = renderMd(kf, af, di, or);
  }

  // Final hard guard if task title/header itself pushed count slightly over
  if (countWords(markdown) > maxWords) {
    markdown = trimWords(markdown, maxWords - 1) + "\n";
  }

  const briefingWordCount = countWords(markdown);
  const compressionRatio = briefingWordCount > 0 ? Number((sourceWordCount / briefingWordCount).toFixed(2)) : 1;
  const reductionPct =
    sourceWordCount > 0 ? Number((((sourceWordCount - briefingWordCount) / sourceWordCount) * 100).toFixed(2)) : 0;
  const runtimeMs = Number((performance.now() - t0).toFixed(2));

  return {
    blackboard_id: bb.id,
    task: bb.task,
    iteration: bb.iteration,
    pass_gate: audit.pass_gate,
    runtime_ms: runtimeMs,
    source_word_count: sourceWordCount,
    briefing_word_count: briefingWordCount,
    compression_ratio: compressionRatio,
    reduction_pct: reductionPct,
    total_entries: bb.entries.length,
    total_signals: bb.signals.length,
    total_documents: bb.documents.length,
    audit_summary: audit.summary,
    key_findings: kf,
    audit_flags: af,
    disputed_items: di,
    open_risks: or,
    markdown,
  };
}

// ── Zero-Dependency Minimal OOXML .docx (ZIP + XML) Writer ────────────

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const uncompressed = file.data;
    const compressed = deflateRawSync(uncompressed);
    const crc = crc32(uncompressed);

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4);         // version needed
    lfh.writeUInt16LE(0, 6);          // flags
    lfh.writeUInt16LE(8, 8);          // method: deflate
    lfh.writeUInt16LE(0, 10);         // mod time
    lfh.writeUInt16LE(0x5421, 12);    // mod date (fixed deterministic date)
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localChunks.push(lfh, nameBuf, compressed);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompressed.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralChunks.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

function wParagraph(text: string, opts: { style?: string; bold?: boolean; italic?: boolean; color?: string; sizeHalfPts?: number; spaceAfter?: number } = {}): string {
  const pPr: string[] = [];
  if (opts.style) pPr.push(`<w:pStyle w:val="${opts.style}"/>`);
  if (opts.spaceAfter !== undefined) pPr.push(`<w:spacing w:after="${opts.spaceAfter}"/>`);
  const rPr: string[] = [];
  if (opts.bold) rPr.push("<w:b/>");
  if (opts.italic) rPr.push("<w:i/>");
  if (opts.color) rPr.push(`<w:color w:val="${opts.color}"/>`);
  if (opts.sizeHalfPts) rPr.push(`<w:sz w:val="${opts.sizeHalfPts}"/><w:szCs w:val="${opts.sizeHalfPts}"/>`);
  return `<w:p>${pPr.length ? `<w:pPr>${pPr.join("")}</w:pPr>` : ""}<w:r>${rPr.length ? `<w:rPr>${rPr.join("")}</w:rPr>` : ""}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r></w:p>`;
}

function wBullet(prefix: string, body: string, citation?: string): string {
  const runs: string[] = [
    `<w:r><w:rPr><w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t xml:space="preserve">${xmlEsc(prefix)} </w:t></w:r>`,
    `<w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t xml:space="preserve">${xmlEsc(body)}</w:t></w:r>`,
  ];
  if (citation) {
    runs.push(`<w:r><w:rPr><w:i/><w:color w:val="4B5563"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve"> (${xmlEsc(citation)})</w:t></w:r>`);
  }
  return `<w:p><w:pPr><w:ind w:left="360" w:hanging="180"/><w:spacing w:after="70"/></w:pPr><w:r><w:rPr><w:color w:val="0F4C5C"/><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">&#x2022; </w:t></w:r>${runs.join("")}</w:p>`;
}

function wTable(headers: string[], rows: string[][]): string {
  const borderXml = `<w:tblBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="6" w:color="64748B"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/></w:tblBorders>`;
  const hdrCells = headers
    .map(h => `<w:tc><w:tcPr><w:shd w:val="clear" w:fill="EEF2F7"/></w:tcPr><w:p><w:pPr><w:spacing w:after="20"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/><w:color w:val="0F172A"/></w:rPr><w:t xml:space="preserve">${xmlEsc(h)}</w:t></w:r></w:p></w:tc>`)
    .join("");
  const bodyRows = rows
    .map(row => `<w:tr>${row.map(cell => `<w:tc><w:p><w:pPr><w:spacing w:after="20"/></w:pPr><w:r><w:rPr><w:sz w:val="18"/><w:color w:val="1E293B"/></w:rPr><w:t xml:space="preserve">${xmlEsc(cell)}</w:t></w:r></w:p></w:tc>`).join("")}</w:tr>`)
    .join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="9360" w:type="dxa"/>${borderXml}<w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tr>${hdrCells}</w:tr>${bodyRows}</w:tbl>`;
}

/**
 * Generate a valid, zero-dependency OOXML `.docx` file Buffer from a ConciseBriefing.
 * Compatible with Microsoft Word, Google Docs, LibreOffice, and the Irys for Word Add-In.
 */
export function buildDocxBuffer(briefing: ConciseBriefing): Buffer {
  const s = briefing.audit_summary;
  const bodyParts: string[] = [
    wParagraph(`Executive Audit Briefing`, { style: "Title", color: "0F4C5C", sizeHalfPts: 36, spaceAfter: 60 }),
    wParagraph(trimWords(briefing.task || briefing.blackboard_id, 26), { bold: true, color: "111827", sizeHalfPts: 24, spaceAfter: 120 }),
    wTable(
      ["Metric", "Value", "Metric", "Value"],
      [
        ["Blackboard ID", briefing.blackboard_id, "Audit Gate", briefing.pass_gate ? "PASS" : "FAIL"],
        ["Entries / Sources", `${briefing.total_entries} / ${briefing.total_documents}`, "Errors / Entity Vars", `${s.errors} / ${s.by_category.entity_variance}`],
        ["Briefing Words", `${briefing.briefing_word_count} (from ${briefing.source_word_count})`, "Compression", `${briefing.compression_ratio}x (${briefing.reduction_pct}% shorter)`],
      ],
    ),
    wParagraph("", { spaceAfter: 80 }),
  ];

  if (briefing.key_findings.length > 0) {
    bodyParts.push(wParagraph("Key Verified Findings", { style: "Heading1", color: "0F4C5C", sizeHalfPts: 26, spaceAfter: 60 }));
    for (const kf of briefing.key_findings) {
      bodyParts.push(wBullet(`[${kf.type.toUpperCase()} · ${Math.round(kf.confidence * 100)}%]`, kf.text, kf.citation));
    }
  }

  if (briefing.audit_flags.length > 0) {
    bodyParts.push(wParagraph("Audit Discrepancies (bb_audit)", { style: "Heading1", color: "991B1B", sizeHalfPts: 26, spaceAfter: 60 }));
    bodyParts.push(
      wTable(
        ["Severity", "Category", "Finding", "Entry IDs", "Suggested Action"],
        briefing.audit_flags.map(f => [
          f.severity.toUpperCase(),
          f.category,
          trimWords(f.title, 14),
          f.entry_ids.slice(0, 3).join(", "),
          trimWords(f.suggested_action, 14),
        ]),
      ),
    );
    bodyParts.push(wParagraph("", { spaceAfter: 60 }));
  }

  if (briefing.disputed_items.length > 0) {
    bodyParts.push(wParagraph("Disputed Claims", { style: "Heading1", color: "92400E", sizeHalfPts: 26, spaceAfter: 60 }));
    for (const d of briefing.disputed_items) {
      bodyParts.push(wBullet("[DISPUTED]", d.text, d.citation));
    }
  }

  if (briefing.open_risks.length > 0) {
    bodyParts.push(wParagraph("Open High-Priority Signals", { style: "Heading1", color: "1E3A8A", sizeHalfPts: 26, spaceAfter: 60 }));
    for (const r of briefing.open_risks) {
      bodyParts.push(wBullet("[OPEN]", r));
    }
  }

  bodyParts.push(
    wParagraph(
      `Generated deterministically by @iqidis/blackboard-mcp ($0 LLM cost, ${briefing.runtime_ms}ms). Ready for review in Microsoft Word and Irys for Word.`,
      { italic: true, color: "64748B", sizeHalfPts: 16, spaceAfter: 0 },
    ),
  );

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${bodyParts.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="900" w:right="900" w:bottom="900" w:left="900"/></w:sectPr></w:body>` +
    `</w:document>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:rPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:spacing w:before="140" w:after="60"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>` +
    `</w:styles>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `</Types>`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`;

  const docRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  return buildZip([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(relsXml, "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(docRelsXml, "utf8") },
    { name: "word/styles.xml", data: Buffer.from(stylesXml, "utf8") },
    { name: "word/document.xml", data: Buffer.from(documentXml, "utf8") },
  ]);
}
