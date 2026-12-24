#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

import type { Blackboard, Document, Signal } from "./types.js";
import { blackboards, saveState, loadState, listAllBlackboards, stateDir, genSignalId } from "./store.js";
import { bbSummary, addEntriesToBb, entryDict, signalDict, docDict } from "./logic.js";
import {
  renderCreate, renderList, renderAddDocument, renderAddEntries,
  renderAddSignal, renderGetState, renderMarkRead, renderSearch,
  renderConvergence, renderSynthesis, renderIterate, renderSnapshot,
  renderExportConfirmation, renderDiagramConfirmation, convergenceScore,
} from "./render/fmt.js";
import { renderMermaidDiagram } from "./render/mermaid.js";
import { renderBlackboardExportHtml } from "./render/html.js";
import { verify, impact, reaffirm, makeWitness, readProjectFile, watchNamedFiles, watchLiveFiles, linkTypedNumbers, sha256, type WitnessSpec, type VerifyReport } from "./witness.js";
import { attachValue } from "./reactive.js";
import { renderMemoHtml } from "./render/memo.js";
import { issueReceipt, loadReceipt, listReceipts, compareReceipt, receiptPath } from "./receipt.js";
import { renderVerify, renderImpact, renderReaffirm, renderWitnessAttach, liveWitnessNotes } from "./render/witness_fmt.js";

// ── Output Mode ───────────────────────────────────────────────────────

const OUTPUT_MODE = process.env.BLACKBOARD_MCP_OUTPUT || "rich";

function toolResult(jsonPayload: unknown, richText: string) {
  const text = OUTPUT_MODE === "json" ? JSON.stringify(jsonPayload, null, 2) : richText;
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(msg: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: msg }) }] };
}

// ── MCP Server ────────────────────────────────────────────────────────

const INSTRUCTIONS = `Blackboard MCP provides persistent structured reasoning for complex tasks.

Blackboards persist across sessions in the project's .blackboard/ directory. When you start working, ALWAYS call bb_list first to check for existing blackboards — previous sessions may have built relevant knowledge you can read and extend instead of starting from scratch.

USE THIS when the task involves:
- Analyzing, comparing, or synthesizing information from multiple sources
- Multi-step reasoning where intermediate findings matter
- Any task where accuracy, provenance, or contradiction tracking matter
- Building understanding of a codebase, system, or domain over time
- Continuing work started in a previous session

DO NOT USE for simple questions with obvious answers.

Workflow — new analysis:
1. Call bb_list to check for existing blackboards on this topic.
2. If none exist, call bb_create with your task description.
3. Read documents with your file tools, then call bb_add_document to register text. For a Word file (.docx) or any text file in the project, pass bb_add_document its path instead: the server reads it and gives you the text.
4. Call bb_add_entries to record findings (observation, analysis, calculation, strategy, gap).
5. Connect entries: supports_entries, contradicts_entries, opens_questions, addresses_signals.
6. Call bb_convergence before your final answer — resolve blockers first.
7. Call bb_synthesis to assemble the answer from blackboard state.

Workflow — continuing from existing blackboard:
1. Call bb_list and find the relevant blackboard.
2. Call bb_get_state to see what was already recorded.
3. Build on existing entries — add new findings, resolve open signals, address gaps.
4. Call bb_convergence and bb_synthesis when ready.

Visualization tools:
- Call bb_diagram to generate a Mermaid graph of the reasoning topology.
- Call bb_export to create a self-contained interactive HTML visualization.

Entry types: observation (source-grounded fact), analysis (interpretation), calculation (derived work), strategy (framing decision), gap (missing evidence).

Every entry SHOULD include a short label (3-6 words) — this is what appears on graph nodes and cross-reference buttons in the visualization. Good labels: "Revenue growth decelerating", "Auth middleware race condition", "Missing test coverage for edge cases". Bad labels: "e4", "finding 1", "observation".

The blackboard automatically tracks contradictions, creates signals from open questions, and computes convergence. Your answer should be assembled from blackboard state — this ensures provenance and surfaces contradictions.

Live Witness — memory that notices when the world changes:
- Any entry whose source.evidence quotes a registered document verbatim gets a witness automatically.
- For facts about files or web pages, pass witness: {kind: "file"|"url", target, expect} on the entry (expect = short text that must still be there, including the value itself, e.g. "max_attempts: 4", not just "max_attempts"). Target the file or page that holds the value, not one that describes it. Witness facts you will rely on later, especially values that can change: config, prices, versions, statutes, status.
- State the values in the entry's content (numbers, sections, names, versions, dates, identifiers) and name the file they came from. The witness also pins the source lines that carry them, and watches any project file the entry names, so a change to any of them is caught even if expect misses it or the witness points elsewhere.
- Witness the place that shows the values, not a note that only says where they are: if a note sends you to a page, witness the page (kind url). A witness whose target holds none of the entry's values is refused.
- Use derived_from on analyses to name the entries they rest on. Lineage is also inferred from entry IDs mentioned in the text and from shared numbers, sections and identifiers.
- Reads check themselves: bb_get_state, bb_search and bb_synthesis re-check the witnesses of what they return (bb_synthesis: only what the answer rests on). A fact whose witness breaks becomes stale, everything resting on it becomes at_risk, and a reverification signal opens. Re-check those with your own tools, then record the new value with supersedes_entries, or call bb_reaffirm.
- bb_impact shows what would break if an entry were false. bb_verify checks witnesses on demand.

Reactive memory — conclusions that recompute:
- When a fact states one value that matters (a threshold, rate, cap, multiplier, date), add value: {name, is} alongside its witness. If the source later changes only that value, the fact is revised in place rather than going stale.
- When a conclusion follows from values by arithmetic or comparison, add rule: {expr, given, says}. Example: {expr: "cart_total >= free_shipping_min", given: {cart_total: 45}, says: {true: "A $45 cart ships free.", false: "A $45 cart pays shipping."}}. The rule runs now; when an input changes it runs again, its text is rewritten from says, and if the answer did not change nothing downstream is disturbed.
- Deadlines: give dates as the source writes them (value: {name: "term_end", is: "30 June 2027"}) and work the deadline out with a rule, not in your head: {expr: "term_end - notice_days", says: "The last day to give notice is {result}."}. Use add_months(term_end, -3) for months. Name every number that comes from the source (the 60 in 60 days' notice is a value too), and always give says, so the text can be rewritten when the answer moves. Rules count calendar days only; say so if weekends, holidays or a deemed-service clause could matter.
- When the source is a file in the project, including a Word file (.docx), witness the file (kind file), not a registered copy of its text: the copy never changes.
- Entries marked revised were updated from their source: cite the new text. Their earlier text is kept in revisions.`;

const server = new McpServer({
  name: "blackboard",
  version: "0.2.0",
}, {
  instructions: INSTRUCTIONS,
});

/** Every read checks the facts it returns (cached), so memory never hands back a fact whose witness broke. */
async function verifyRead(bb: Blackboard, ids: string[]): Promise<VerifyReport | undefined> {
  if (!ids.length || !bb.entries.some(e => e.witness)) return undefined;
  const report = await verify(bb, { scope: ids, maxAgeSeconds: 60 });
  if (report.checked || report.closed_signals.length) saveState(bb);
  return report.in_scope ? report : undefined;
}

// ── Tool: bb_create ───────────────────────────────────────────────────

server.tool(
  "bb_create",
  "Create a new blackboard for structured reasoning. Returns the blackboard ID for subsequent calls.",
  {
    task: z.string().describe("What you want to analyze, investigate, or reason about."),
    metadata: z.string().optional().describe("Optional JSON metadata string."),
  },
  async ({ task, metadata }) => {
    const bbId = randomUUID().slice(0, 8);
    let meta: Record<string, unknown> = {};
    if (metadata) {
      try { meta = JSON.parse(metadata); } catch { /* ignore */ }
    }
    const bb: Blackboard = {
      id: bbId,
      task,
      iteration: 0,
      entries: [],
      signals: [],
      documents: [],
      metadata: meta,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    blackboards.set(bbId, bb);
    saveState(bb);

    const summary = bbSummary(bb);
    const payload = {
      blackboard_id: bbId,
      task,
      summary,
      entry_template: {
        type: "observation",
        content: "Concise source-grounded finding.",
        source: { document: "doc_id", section: "section name", evidence: "short quote" },
        confidence: 0.8,
        tags: [],
        opens_questions: [],
        supports_entries: [],
        contradicts_entries: [],
        addresses_signals: [],
      },
      next_steps: [
        "Read your source documents and call bb_add_document to register them.",
        "Call bb_add_entries with typed findings as you read and reason.",
        "Use opens_questions to flag unresolved issues (they become signals).",
        "Call bb_convergence before finalizing — resolve critical blockers first.",
        "Call bb_synthesis to assemble your final answer from blackboard state.",
      ],
    };

    return toolResult(payload, renderCreate(bbId, task, summary));
  }
);

/** Longest document text returned to the agent in one reply. */
const MAX_RETURNED = 60000;

// ── Tool: bb_add_document ─────────────────────────────────────────────

server.tool(
  "bb_add_document",
  "Register a document's text on the blackboard for provenance tracking. For a file in the project, including a Word file (.docx), pass path and the server reads it and returns the text. Otherwise read the document yourself and pass name and text.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    path: z.string().optional().describe("Project-relative path of a text or .docx file for the server to read."),
    name: z.string().optional().describe("Document name or file path (defaults to path)."),
    text: z.string().optional().describe("The full document text (not needed with path)."),
    sections: z.array(z.string()).optional().describe("Section headings found in the document."),
  },
  async ({ blackboard_id, path, name: givenName, text: givenText, sections }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");
    let text = givenText, name = givenName, read = "";
    if (text === undefined && path) {
      const got = await readProjectFile(path);
      if ("error" in got) return errorResult(got.error);
      text = got.text;
      name ??= got.path;
      read = text.length > MAX_RETURNED ? `${text.slice(0, MAX_RETURNED)}\n[The first ${MAX_RETURNED} of ${text.length} characters.]` : text;
    }
    name ??= path;
    if (text === undefined || !name) return errorResult("Pass path, or both name and text");
    const readBack = read ? { text: read } : {};
    const shown = read ? `\n\n${read}` : "";

    let detectedSections = sections || [];
    if (detectedSections.length === 0) {
      const headerPattern = /^#{1,4}\s+(.+)$/gm;
      let match;
      while ((match = headerPattern.exec(text)) !== null) {
        detectedSections.push(match[1].trim());
      }
    }

    // Live Witness: the same document registered again is a new version, not a second document.
    const existing = bb.documents.find(d => d.name === name);
    if (existing) {
      if (sha256(existing.text) === sha256(text)) {
        const payload = { doc_id: existing.id, name, text_length: text.length, sections: existing.sections, unchanged: true, ...readBack, summary: bbSummary(bb) };
        return toolResult(payload, renderAddDocument(existing.id, name, text.length, existing.sections, bb.documents, bbSummary(bb), bb) + `\nLive Witness: ${existing.id} is unchanged.` + shown);
      }
      existing.versions = [...(existing.versions ?? []), { sha256: sha256(existing.text), replaced_at: new Date().toISOString(), length: existing.text.length }];
      existing.text = text;
      existing.sections = detectedSections;
      existing.sections_read = existing.sections_read.filter(sec => detectedSections.includes(sec));
      const onDoc = bb.entries.filter(e => e.witness?.kind === "source" && e.witness.target === existing.id).map(e => e.id);
      const report = await verify(bb, { scope: onDoc, withAncestors: false });
      saveState(bb);
      const payload = {
        doc_id: existing.id, name, text_length: text.length, sections: existing.sections,
        new_version: existing.versions.length + 1,
        live_witness: report,
        ...readBack,
        summary: bbSummary(bb),
      };
      return toolResult(payload, renderAddDocument(existing.id, name, text.length, existing.sections, bb.documents, bbSummary(bb), bb)
        + `\nLive Witness: ${existing.id} updated to version ${existing.versions.length + 1}.` + (onDoc.length ? "\n" + renderVerify(bb, report) : "") + shown);
    }

    const docId = `doc_${bb.documents.length + 1}`;
    const doc: Document = {
      id: docId,
      name,
      text,
      sections: detectedSections,
      sections_read: [],
      read_status: "unread",
    };
    bb.documents.push(doc);
    saveState(bb);

    const payload = {
      doc_id: docId,
      name,
      text_length: text.length,
      sections: doc.sections,
      ...readBack,
      summary: bbSummary(bb),
    };

    return toolResult(payload, renderAddDocument(docId, name, text.length, doc.sections, bb.documents, bbSummary(bb), bb) + shown);
  }
);

// ── Tool: bb_add_entries ──────────────────────────────────────────────

server.tool(
  "bb_add_entries",
  `Add structured findings to the blackboard. The blackboard automatically: creates signals from opens_questions, marks contradictions as disputed, resolves signals from addresses_signals, and propagates confidence.`,
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    entries: z.union([
      z.array(z.object({
        type: z.enum(["observation", "analysis", "calculation", "strategy", "gap"]).optional().describe("Entry type (default: observation)."),
        label: z.string().optional().describe("Short human-readable label (3-6 words). Shown on graph nodes and cross-references. Example: 'Revenue growth slowing', 'Memory leak in worker pool'."),
        content: z.string().describe("The finding text."),
        source: z.object({
          document: z.string().describe("Document ID."),
          section: z.string().optional().describe("Section heading."),
          evidence: z.string().optional().describe("Short quote or source locator."),
        }).optional().describe("Source provenance."),
        confidence: z.number().min(0).max(1).optional().describe("Confidence 0.0-1.0 (default: 0.7)."),
        tags: z.array(z.string()).optional(),
        opens_questions: z.array(z.string()).optional().describe("Questions raised — become signals."),
        supports_entries: z.array(z.string()).optional().describe("Entry IDs this supports."),
        contradicts_entries: z.array(z.string()).optional().describe("Entry IDs this contradicts."),
        supersedes_entries: z.array(z.string()).optional().describe("Entry IDs this supersedes."),
        addresses_signals: z.array(z.string()).optional().describe("Signal IDs this resolves."),
        derived_from: z.array(z.string()).optional().describe("Live Witness: entry IDs this entry rests on. If they stop holding, this entry is put at risk."),
        value: z.object({
          name: z.string().describe("A name for the value, e.g. free_shipping_min, overtime_multiplier, weekly_hours_cap."),
          is: z.union([z.number(), z.string()]).describe("The value as the source states it now, e.g. 50, or a date such as 30 June 2027."),
        }).optional().describe("Reactive memory: the one value this fact states. With a witness, the value is followed in its source: if only the value changes, the fact is revised in place and rules using it re-run."),
        rule: z.object({
          expr: z.string().describe("How the conclusion follows from named values, e.g. 'cart_total >= free_shipping_min' or 'base_pay * overtime_multiplier'. Operators: + - * / % < <= > >= == != and or not, a ? b : c, min max abs round floor ceil. Dates: date - days, date + days, date - date (days), comparisons, add_months(date, n), add_years(date, n)."),
          given: z.record(z.union([z.number(), z.string(), z.boolean()])).optional().describe("Values fixed by the question, e.g. {cart_total: 45}."),
          says: z.union([z.object({ true: z.string().optional(), false: z.string().optional() }), z.string()]).optional().describe("What the entry says for each result, e.g. {true: 'A $45 cart ships free.', false: 'A $45 cart pays shipping.'}, or a template like 'Overtime pay is ₹{result} an hour.' Used to rewrite the entry when the result changes."),
          name: z.string().optional().describe("Name the result so later rules can use it."),
        }).optional().describe("Reactive memory: a conclusion worked out from named values. It re-runs when they change; if its answer is the same, nothing built on it is disturbed."),
        witness: z.object({
          kind: z.enum(["source", "file", "url"]).describe("source: a registered document; file: a project file; url: a web page."),
          target: z.string().optional().describe("Document ID, project-relative file path, or http(s) URL. Defaults to source.document for kind source."),
          expect: z.string().optional().describe("Short text that must still be present. Omit to compare a fingerprint of the whole content instead."),
        }).optional().describe("Live Witness: how to check later that this fact still holds."),
      })),
      z.string().describe("JSON array of entry objects (legacy string format)."),
    ]).describe("Array of entry objects, or a JSON string encoding such an array."),
    worker_id: z.string().optional().describe("Who created these entries (default: agent)."),
  },
  async ({ blackboard_id, entries, worker_id }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    let rawEntries: unknown[];
    if (typeof entries === "string") {
      try {
        rawEntries = JSON.parse(entries);
      } catch (e) {
        return errorResult(`Invalid entries JSON: ${e}`);
      }
      if (!Array.isArray(rawEntries)) {
        return errorResult("entries must be a JSON array");
      }
    } else {
      rawEntries = entries;
    }

    const { newEntries, newSignals, witnessSpecs, reactiveErrors, ripples } = addEntriesToBb(bb, rawEntries, worker_id || "agent");
    const witnessErrors: Array<{ id: string; error: string }> = [];
    for (const { entry, spec } of witnessSpecs) {
      const r = await makeWitness(bb, entry, spec);
      if (r.witness) {
        entry.witness = r.witness;
        if (entry.value && !entry.rule && r.content !== undefined) {
          const err = attachValue(entry, r.content);
          if (err) reactiveErrors.push({ id: entry.id, error: `value not tracked: ${err}` });
        }
      }
      else witnessErrors.push({ id: entry.id, error: r.error! });
    }
    await watchLiveFiles(bb, newEntries);
    for (const entry of newEntries) await watchNamedFiles(entry);
    const linked = await linkTypedNumbers(bb, newEntries);
    saveState(bb);

    const payload = {
      created_entries: newEntries.map(entryDict),
      new_signals: newSignals.map(signalDict),
      live_witness: {
        ripples: ripples.map(r => ({ root: r.root, at_risk: r.at_risk, signal: r.signal?.id })),
        witness_errors: witnessErrors,
        ...(reactiveErrors.length ? { value_errors: reactiveErrors } : {}),
        ...(linked.length ? { linked_numbers: linked } : {}),
      },
      summary: bbSummary(bb),
    };

    return toolResult(payload, renderAddEntries(newEntries, newSignals, bb) + liveWitnessNotes(bb, { entries: newEntries, ripples, witnessErrors, reactiveErrors })
      + linked.map(l => `\nThe ${l.is} in ${l.rule}'s rule is stated by ${l.fact}, so the rule now follows it as ${l.name}.`).join(""));
  }
);

// ── Tool: bb_add_signal ───────────────────────────────────────────────

server.tool(
  "bb_add_signal",
  "Add a signal (question, gap, or issue) to the blackboard. Signals are deduplicated.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    signal_type: z.enum(["question", "convergence_gap", "contradiction_resolution", "source_gap"]).describe("Type of signal."),
    content: z.string().describe("Description of the question or gap."),
    priority: z.enum(["low", "medium", "high", "critical"]).optional().describe("Signal priority (default: medium)."),
    origin_entry: z.string().optional().describe("Entry ID that raised this signal."),
  },
  async ({ blackboard_id, signal_type, content, priority, origin_entry }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const exists = bb.signals.some(
      s => s.status === "open" && s.content.toLowerCase() === content.toLowerCase()
    );
    if (exists) {
      const payload = { deduped: true, summary: bbSummary(bb) };
      const fakeSig: Signal = { id: "", type: signal_type, content, origin_entry: origin_entry || "", priority: priority || "medium", status: "open", addressed_by: null, iteration_created: bb.iteration };
      return toolResult(payload, renderAddSignal(fakeSig, true, bb));
    }

    const sig: Signal = {
      id: genSignalId(),
      type: signal_type,
      content,
      origin_entry: origin_entry || "",
      priority: priority || "medium",
      status: "open",
      addressed_by: null,
      iteration_created: bb.iteration,
    };
    bb.signals.push(sig);
    saveState(bb);

    const payload = {
      signal: signalDict(sig),
      deduped: false,
      summary: bbSummary(bb),
    };

    return toolResult(payload, renderAddSignal(sig, false, bb));
  }
);

// ── Tool: bb_get_state ────────────────────────────────────────────────

server.tool(
  "bb_get_state",
  "Inspect the current blackboard state: entries, signals, documents, and reasoning graph.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    entry_status: z.string().optional().describe("Comma-separated entry statuses to include (default: active,disputed,at_risk,stale)."),
    max_entries: z.number().optional().describe("Maximum entries to return (default: 100)."),
    verify: z.boolean().optional().describe("Re-check the witnesses of the entries returned first (default: true, cached 60s)."),
  },
  async ({ blackboard_id, entry_status, max_entries, verify: doVerify }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const statuses = new Set((entry_status || "active,disputed,at_risk,stale").split(","));
    const verification = doVerify === false ? undefined : await verifyRead(bb, bb.entries.filter(e => statuses.has(e.status)).map(e => e.id));
    const filtered = bb.entries.filter(e => statuses.has(e.status)).slice(0, max_entries || 100);
    const openSigs = bb.signals.filter(s => s.status === "open");

    const payload = {
      blackboard_id: bb.id,
      task: bb.task,
      summary: bbSummary(bb),
      entries: filtered.map(entryDict),
      signals: openSigs.map(signalDict),
      documents: bb.documents.map(docDict),
    };

    return toolResult({ ...payload, verification }, renderGetState(bb, filtered, openSigs) + liveWitnessNotes(bb, { verify: verification }));
  }
);

// ── Tool: bb_mark_read ────────────────────────────────────────────────

server.tool(
  "bb_mark_read",
  "Mark document sections as read. Call this after you've read parts of a document to track coverage.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    doc_id: z.string().describe("Document ID."),
    sections: z.array(z.string()).optional().describe("Section names to mark as read. If omitted, marks entire document as read."),
  },
  async ({ blackboard_id, doc_id, sections }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const doc = bb.documents.find(d => d.id === doc_id);
    if (!doc) return errorResult("Document not found");

    if (sections) {
      for (const s of sections) {
        if (!doc.sections_read.includes(s)) doc.sections_read.push(s);
      }
      if (doc.sections.length > 0 && doc.sections.every(s => doc.sections_read.includes(s))) {
        doc.read_status = "fully_read";
      } else if (doc.sections_read.length > 0) {
        doc.read_status = "partially_read";
      }
    } else {
      doc.sections_read = [...doc.sections];
      doc.read_status = "fully_read";
    }

    saveState(bb);

    const payload = {
      doc_id: doc.id,
      read_status: doc.read_status,
      sections_read: doc.sections_read,
      summary: bbSummary(bb),
    };

    return toolResult(payload, renderMarkRead(doc, sections, bb));
  }
);

// ── Tool: bb_search ───────────────────────────────────────────────────

server.tool(
  "bb_search",
  "Search documents AND entries on the blackboard for a pattern (case-insensitive).",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    query: z.string().describe("Text pattern to search for."),
    max_results: z.number().optional().describe("Maximum results (default: 20)."),
    context_chars: z.number().optional().describe("Characters of context around each match (default: 500)."),
    verify: z.boolean().optional().describe("Re-check the witnesses of matching entries first (default: true, cached 60s)."),
  },
  async ({ blackboard_id, query, max_results, context_chars, verify: doVerify }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    let verification: VerifyReport | undefined;
    if (doVerify !== false) {
      const q = query.toLowerCase();
      verification = await verifyRead(bb, bb.entries.filter(e => e.content.toLowerCase().includes(q)).map(e => e.id));
    }

    const maxR = max_results || 20;
    const ctxChars = context_chars || 500;
    const results: Array<{ doc_id: string; name: string; start: number; end: number; snippet: string }> = [];

    try {
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      for (const doc of bb.documents) {
        if (results.length >= maxR) break;
        let match;
        while ((match = pattern.exec(doc.text)) !== null && results.length < maxR) {
          const start = Math.max(0, match.index - Math.floor(ctxChars / 2));
          const end = Math.min(doc.text.length, match.index + match[0].length + Math.floor(ctxChars / 2));
          results.push({
            doc_id: doc.id, name: doc.name,
            start, end,
            snippet: doc.text.slice(start, end),
          });
        }
      }
    } catch {
      return errorResult("Invalid search pattern");
    }

    const entryMatches: Array<{ entry_id: string; type: string; content: string; confidence: number; status: string }> = [];
    try {
      const ep = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      for (const e of bb.entries) {
        if (entryMatches.length >= maxR) break;
        if (ep.test(e.content)) {
          entryMatches.push({ entry_id: e.id, type: e.type, content: e.content, confidence: e.confidence, status: e.status });
        }
      }
    } catch { /* already handled */ }

    const payload = { query, document_results: results, entry_results: entryMatches, total_documents: results.length, total_entries: entryMatches.length };

    return toolResult({ ...payload, verification }, renderSearch(query, results, entryMatches) + liveWitnessNotes(bb, { verify: verification }));
  }
);

// ── Tool: bb_convergence ──────────────────────────────────────────────

server.tool(
  "bb_convergence",
  "Check if the blackboard analysis is complete. Returns blockers: critical signals, disputed entries, unread documents. Do NOT present a final answer while blockers exist.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
  },
  async ({ blackboard_id }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const openSigs = bb.signals.filter(s => s.status === "open");
    const critical = openSigs.filter(s => s.priority === "critical");
    const high = openSigs.filter(s => s.priority === "high");
    const disputed = bb.entries.filter(e => e.status === "disputed");
    const unread = bb.documents.filter(d => d.read_status === "unread");
    const partial = bb.documents.filter(d => d.read_status === "partially_read");
    const stale = bb.entries.filter(e => e.status === "stale");
    const atRisk = bb.entries.filter(e => e.status === "at_risk");

    const blockers: string[] = [];
    if (critical.length) blockers.push(`${critical.length} critical signal(s) unresolved`);
    if (disputed.length) blockers.push(`${disputed.length} disputed entry/entries`);
    if (unread.length) blockers.push(`${unread.length} document(s) completely unread`);
    if (stale.length) blockers.push(`${stale.length} fact(s) no longer hold (stale)`);
    if (atRisk.length) blockers.push(`${atRisk.length} entry/entries rest on facts that changed (at_risk)`);

    const payload = {
      converged: blockers.length === 0,
      blockers,
      critical_signals: critical.map(signalDict),
      high_signals: high.map(signalDict),
      disputed_entries: disputed.map(entryDict),
      stale_entries: stale.map(entryDict),
      at_risk_entries: atRisk.map(entryDict),
      unread_documents: unread.map(docDict),
      partially_read_documents: partial.map(docDict),
      summary: bbSummary(bb),
    };

    return toolResult(payload, renderConvergence(bb));
  }
);

// ── Tool: bb_synthesis ────────────────────────────────────────────────

server.tool(
  "bb_synthesis",
  "Get everything needed to synthesize a final answer. Returns must-include entries, disputed entries, and open signals. Live Witness first re-checks the witnesses the answer rests on, so facts that changed are flagged, not cited. Base your answer on THIS, not on memory.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    verify: z.boolean().optional().describe("Re-check the witnesses the answer rests on first (default: true)."),
    max_age_seconds: z.number().optional().describe("Skip witnesses checked within this many seconds (default: 60)."),
  },
  async ({ blackboard_id, verify: doVerify, max_age_seconds }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const verification = doVerify === false ? undefined : await verify(bb, { scope: "answer", maxAgeSeconds: max_age_seconds ?? 60 });
    if (verification && (verification.checked || verification.closed_signals.length)) saveState(bb);

    const active = bb.entries.filter(e => e.status === "active");
    const highConf = active.filter(e => e.confidence >= 0.6);
    const disputed = bb.entries.filter(e => e.status === "disputed");
    const openSigs = bb.signals.filter(s => s.status === "open");

    const payload = {
      task: bb.task,
      must_include_entries: highConf.map(entryDict),
      disputed_entries: disputed.map(entryDict),
      changed_since_recorded: {
        stale_entries: bb.entries.filter(e => e.status === "stale").map(entryDict),
        at_risk_entries: bb.entries.filter(e => e.status === "at_risk").map(entryDict),
      },
      verification,
      open_signals: openSigs.map(signalDict),
      documents: bb.documents.map(d => ({ name: d.name, read_status: d.read_status })),
      summary: bbSummary(bb),
    };

    return toolResult(payload, renderSynthesis(bb) + liveWitnessNotes(bb, { verify: verification }));
  }
);

// ── Tool: bb_iterate ──────────────────────────────────────────────────

server.tool(
  "bb_iterate",
  "Advance the blackboard iteration. Optionally expires stale low/medium signals.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    expire_stale: z.boolean().optional().describe("Expire stale low/medium signals (default: true)."),
  },
  async ({ blackboard_id, expire_stale }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const prevIteration = bb.iteration;
    bb.iteration++;
    const expired: Signal[] = [];
    if (expire_stale !== false) {
      const threshold = bb.iteration - 3;
      for (const s of bb.signals) {
        if (s.status === "open" && (s.priority === "low" || s.priority === "medium") && s.iteration_created < threshold) {
          s.status = "expired";
          expired.push(s);
        }
      }
    }
    saveState(bb);

    const payload = {
      iteration: bb.iteration,
      expired_signals: expired.map(signalDict),
      summary: bbSummary(bb),
    };

    return toolResult(payload, renderIterate(bb, prevIteration, expired));
  }
);

// ── Tool: bb_snapshot ─────────────────────────────────────────────────

server.tool(
  "bb_snapshot",
  "Save a named snapshot of the current blackboard state.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    label: z.string().optional().describe("Label for the snapshot."),
  },
  async ({ blackboard_id, label }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const d = join(stateDir(blackboard_id), "snapshots");
    mkdirSync(d, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const safeLabel = (label || "").replace(/[^\w-]/g, "_").slice(0, 50);
    const suffix = safeLabel ? `_${safeLabel}` : "";
    const path = join(d, `${ts}${suffix}.json`);
    writeFileSync(path, JSON.stringify(bb, null, 2), "utf-8");

    const payload = { path, summary: bbSummary(bb) };

    return toolResult(payload, renderSnapshot(path, bb));
  }
);

// ── Tool: bb_list ─────────────────────────────────────────────────────

server.tool(
  "bb_list",
  "List all blackboards in this project. Call this FIRST to check for existing analysis you can build on.",
  {},
  async () => {
    const results = listAllBlackboards();

    const payload = {
      blackboards: results,
      hint: results.length > 0
        ? "Existing blackboards found. Call bb_get_state on a relevant one to see its entries and continue the analysis."
        : "No existing blackboards. Call bb_create to start a new analysis.",
    };

    return toolResult(payload, renderList(results));
  }
);

// ── Tool: bb_diagram ──────────────────────────────────────────────────

server.tool(
  "bb_diagram",
  "Generate a Mermaid diagram of the blackboard reasoning graph. Copy the output into any Mermaid renderer for an interactive visual.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    entry_status: z.string().optional().describe("Comma-separated entry statuses to include (default: active,disputed)."),
    max_entries: z.number().optional().describe("Maximum entries in the diagram (default: 100)."),
    include_signals: z.boolean().optional().describe("Include signal nodes (default: true)."),
    direction: z.enum(["TD", "LR"]).optional().describe("Graph direction: TD (top-down) or LR (left-right). Default: TD."),
  },
  async ({ blackboard_id, entry_status, max_entries, include_signals, direction }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    const statusFilter = new Set((entry_status || "active,disputed").split(","));
    const { mermaid, counts } = renderMermaidDiagram(bb, {
      maxEntries: max_entries,
      includeSignals: include_signals,
      direction: direction as "TD" | "LR" | undefined,
      entryStatus: statusFilter,
    });

    const payload = {
      blackboard_id: bb.id,
      nodes: counts.nodes,
      edges: counts.edges,
      mermaid,
    };

    const richText = renderDiagramConfirmation(counts.nodes, counts.edges) + "\n\n```mermaid\n" + mermaid + "\n```";

    return toolResult(payload, richText);
  }
);

// ── Tool: bb_export ───────────────────────────────────────────────────

server.tool(
  "bb_export",
  "Export an interactive HTML visualization of the blackboard. Creates a self-contained file you can open in any browser — no server required.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    path: z.string().optional().describe("Output file path. Default: .blackboard/<id>/exports/<timestamp>.html"),
    format: z.enum(["graph", "memo"]).optional().describe("graph (default): the interactive knowledge graph. memo: the board as a numbered memo with margin notes; if sources changed since it was written, it shows as a redline."),
    memo: z.object({
      to: z.string().optional(), from: z.string().optional(), date: z.string().optional(),
      re: z.string().optional().describe("Subject line. Default: the board's task."),
      note: z.string().optional().describe("Small print at the foot of the memo."),
    }).optional().describe("Memo header, for format memo."),
  },
  async ({ blackboard_id, path, format, memo }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");

    if (format === "memo") {
      const html = renderMemoHtml(bb, memo ?? {});
      const exportDir = join(stateDir(blackboard_id), "exports");
      mkdirSync(exportDir, { recursive: true });
      const outPath = path || join(exportDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-memo.html`);
      writeFileSync(outPath, html, "utf-8");
      return toolResult({ path: outPath, blackboard_id: bb.id, format: "memo" }, `Memo exported to ${outPath}`);
    }

    const { html, counts } = renderBlackboardExportHtml(bb);

    const exportDir = join(stateDir(blackboard_id), "exports");
    mkdirSync(exportDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const outPath = path || join(exportDir, `${ts}-blackboard.html`);
    writeFileSync(outPath, html, "utf-8");

    const payload = {
      path: outPath,
      blackboard_id: bb.id,
      nodes: counts.nodes,
      edges: counts.edges,
    };

    return toolResult(payload, renderExportConfirmation(outPath, bb, counts.nodes, counts.edges));
  }
);

// ── Live Witness tools ────────────────────────────────────────────────

server.tool(
  "bb_witness",
  "Live Witness: attach or replace a witness on existing entries, so the blackboard can later check that each fact still holds. The witness must hold now, or it is rejected.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    witnesses: z.array(z.object({
      entry_id: z.string().describe("Entry to witness."),
      kind: z.enum(["source", "file", "url"]).describe("source: a registered document; file: a project file; url: a web page."),
      target: z.string().optional().describe("Document ID, project-relative file path, or http(s) URL. Defaults to the entry's source document for kind source."),
      expect: z.string().optional().describe("Short text that must still be present. Omit to compare a fingerprint of the whole content."),
    })).describe("Witnesses to attach."),
  },
  async ({ blackboard_id, witnesses }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");
    const attached = [];
    const errors: Array<{ id: string; error: string }> = [];
    for (const w of witnesses) {
      const e = bb.entries.find(x => x.id === w.entry_id);
      if (!e) { errors.push({ id: w.entry_id, error: "entry not found" }); continue; }
      const spec: WitnessSpec = { kind: w.kind, target: w.target, expect: w.expect };
      const r = await makeWitness(bb, e, spec);
      if (r.witness) {
        e.witness = r.witness;
        if (e.value && !e.rule && r.content !== undefined) { const err = attachValue(e, r.content); if (err) errors.push({ id: e.id, error: `value not tracked: ${err}` }); }
        await watchNamedFiles(e); attached.push(e);
      }
      else errors.push({ id: e.id, error: r.error! });
    }
    saveState(bb);
    const payload = { attached: attached.map(entryDict), errors, summary: bbSummary(bb) };
    return toolResult(payload, renderWitnessAttach(bb, attached, errors));
  }
);

server.tool(
  "bb_verify",
  "Live Witness: check that facts still hold. scope 'answer' (default) checks only the witnesses the current answer rests on; 'all' checks every witness; or pass entry IDs. Broken facts become stale and everything resting on them becomes at_risk.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    scope: z.union([z.enum(["answer", "all"]), z.array(z.string())]).optional().describe("'answer', 'all', or a list of entry IDs (their premises are checked too)."),
    max_age_seconds: z.number().optional().describe("Skip witnesses checked within this many seconds (default: 0, check everything in scope)."),
    timeout_ms: z.number().optional().describe("Per-check timeout for URL witnesses (default: 5000)."),
  },
  async ({ blackboard_id, scope, max_age_seconds, timeout_ms }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");
    const report = await verify(bb, { scope: scope ?? "answer", maxAgeSeconds: max_age_seconds ?? 0, timeoutMs: timeout_ms });
    saveState(bb);
    const payload = { ...report, summary: bbSummary(bb) };
    return toolResult(payload, renderVerify(bb, report));
  }
);

server.tool(
  "bb_impact",
  "Live Witness: read-only what-if. If this entry were false, which entries would be at risk, which cited conclusions are affected, and what does it rest on?",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    entry_id: z.string().describe("The entry to imagine false."),
  },
  async ({ blackboard_id, entry_id }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");
    if (!bb.entries.some(e => e.id === entry_id)) return errorResult("Entry not found");
    const report = impact(bb, entry_id);
    return toolResult(report, renderImpact(bb, report));
  }
);

server.tool(
  "bb_reaffirm",
  "Live Witness: settle entries after re-checking them yourself. 'holds' restores at_risk or stale entries (a stale entry's broken witness is dropped; attach a new one with bb_witness). 'retract' withdraws them and puts their own dependents at risk. To record a new value instead, add an entry with supersedes_entries.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    entry_ids: z.array(z.string()).describe("Entries you re-checked."),
    verdict: z.enum(["holds", "retract"]).describe("What you found."),
    worker_id: z.string().optional().describe("Who re-checked them (default: agent)."),
  },
  async ({ blackboard_id, entry_ids, verdict, worker_id }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");
    const r = reaffirm(bb, entry_ids, verdict, worker_id || "agent");
    saveState(bb);
    const payload = { ...r, rippled: r.rippled.map(x => ({ root: x.root, at_risk: x.at_risk, signal: x.signal?.id })), summary: bbSummary(bb) };
    return toolResult(payload, renderReaffirm(bb, verdict, r));
  }
);

// ── Start ─────────────────────────────────────────────────────────────

// ── Answer receipts ───────────────────────────────────────────────────

server.tool(
  "bb_receipt",
  "Live Witness: issue a receipt for an answer you are giving. It records the question, the answer, and every fact and conclusion behind it with the exact source lines. Anyone can check it later with bb_check_receipt (or the blackboard-receipt command) to see whether the answer still holds, or exactly what changed.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    question: z.string().describe("The question the answer responds to."),
    answer: z.string().describe("The answer as given."),
    cites: z.array(z.string()).optional().describe("Entry IDs the answer cites. Default: every active entry the answer would cite."),
  },
  async ({ blackboard_id, question, answer, cites }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");
    const verification = await verify(bb, { scope: cites?.length ? cites : "answer", maxAgeSeconds: 60 });
    if (verification.checked) saveState(bb);
    const notYet = (cites ?? []).filter(id => { const e = bb.entries.find(x => x.id === id); return !e || (e.status !== "active" && e.status !== "disputed"); });
    const r = issueReceipt(bb, question, answer, cites);
    const witnessed = r.items.filter(i => i.witness).length;
    const payload = { receipt: r.id, file: receiptPath(bb.id, r.id), cites: r.cites, items: r.items.length, witnessed, ...(notYet.length ? { warning: `cited entries that do not currently hold: ${notYet.join(", ")}` } : {}), verification };
    const text = `Receipt ${r.id} issued for "${question}".\nIt covers ${r.items.length} facts and conclusions (${witnessed} witnessed at their source).`
      + (notYet.length ? `\nWarning: ${notYet.join(", ")} do not currently hold; the receipt records them as they are.` : "")
      + `\nCheck it any time with bb_check_receipt, or from a shell: blackboard-receipt ${payload.file}`
      + liveWitnessNotes(bb, { verify: verification });
    return toolResult(payload, text);
  }
);

server.tool(
  "bb_check_receipt",
  "Live Witness: check an answer receipt against its sources now. Re-runs every witness it rests on (revising values and re-running rules where the source moved) and says whether the answer still holds, or which statements changed, from what to what, and why.",
  {
    blackboard_id: z.string().describe("The blackboard ID."),
    receipt: z.string().optional().describe("Receipt ID. Omit to list receipts."),
  },
  async ({ blackboard_id, receipt }) => {
    const bb = loadState(blackboard_id);
    if (!bb) return errorResult("Blackboard not found");
    if (!receipt) {
      const all = listReceipts(bb.id);
      return toolResult({ receipts: all }, all.length ? all.map(r => `${r.id}  ${r.issued_at}  ${r.question}`).join("\n") : "No receipts on this blackboard yet.");
    }
    const r = loadReceipt(bb.id, receipt);
    if (!r) return errorResult(`Receipt ${receipt} not found`);
    const verification = await verify(bb, { scope: r.items.map(i => i.entry), maxAgeSeconds: 0 });
    saveState(bb);
    const check = compareReceipt(bb, r);
    const lines = [check.summary];
    for (const c of check.changes) {
      lines.push(`\n${c.entry} (${c.role}) ${c.label}`);
      if (c.now && c.now !== c.was) { lines.push(`  was: ${c.was}`); lines.push(`  now: ${c.now}`); }
      else lines.push(`  ${c.was}`);
      if (c.status_now !== c.status_was) lines.push(`  status: ${c.status_was} → ${c.status_now}`);
      lines.push(`  why: ${c.why}`);
    }
    return toolResult({ ...check, verification }, lines.join("\n"));
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(err => {
  console.error("Server error:", err);
  process.exit(1);
});
