#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { join } from "path";
import {
  activeEnough,
  boardDigest,
  classifySource,
  COORDINATION_TYPES,
  decisionsWithHypothesisBasis,
  outstandingWork,
  publicError,
  STANDINGS,
} from "./logic.js";
import {
  atomicWrite,
  exportBoard,
  inspectBoard,
  listAllBlackboards,
  measureBoard,
  openBoard,
  readBoard,
  transactBoard,
} from "./store.js";
import type { AtlasUpdatePayload, Blackboard, BlackboardRecord, Grounding, StoreError } from "./types.js";
import { renderBlackboardExportHtml } from "./render/html.js";

const VERSION = "1.2.0";
const server = new McpServer(
  { name: "blackboard", version: VERSION },
  { instructions: "Persistent event-sourced blackboard recording and measurement." },
);

function success(payload: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...payload }) }] };
}

function failure(error: StoreError | unknown) {
  const normalized = publicError(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: normalized }) }],
  };
}

function requiredBoard(id: string, read = readBoard): Blackboard {
  const loaded = read(id);
  if (!loaded.ok) throw loaded.error;
  if (!loaded.value) throw { code: "not_found", message: "Blackboard not found" };
  return loaded.value;
}

/** Omitted optional fields must not become keys: explicit undefined would change the request hash. */
function withoutUndefined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

const atlasSchema = z.object({ corpus_dir: z.string(), gen_cursor: z.string() });
const provenanceSchema = z.object({
  source_id: z.string().optional(),
  quote: z.string().optional(),
  atlas_ptr: z.string().optional(),
  verification_status: z.enum(["verified", "failed", "unknown"]).optional(),
  file_sha256: z.string().regex(/^[0-9a-f]{64}$/i).transform(hash => hash.toLowerCase()).optional()
    .describe("SHA-256 of the local corpus file's bytes; bb_check reports when the file no longer matches."),
  locator: z.string().trim().min(1).optional()
    .describe("Position within the source, such as a page, section, or time range. Stored, not interpreted."),
});
const linkSchema = z.object({ target_id: z.string(), kind: z.string().optional() });

function openedPayload(board: Blackboard, created: boolean) {
  return {
    blackboard_id: board.id,
    created,
    revision: board.revision,
    constraints: board.constraints,
    constraint_entries: board.constraints.map((text, index) => ({ constraint_id: `constraint_${index + 1}`, text })),
    tags: board.tags || [],
    atlas: board.atlas,
    ...outstandingWork(board),
  };
}

function updateAtlas({ mode, id, atlas, idempotency_key, rejected }: {
  mode?: string;
  id?: string;
  atlas?: AtlasUpdatePayload["atlas"];
  idempotency_key?: string;
  rejected: Record<string, unknown>;
}) {
  const invalid = (message: string) => ({ code: "invalid_atlas_update", message });
  if (mode === "list") throw invalid("update_atlas cannot be combined with list mode");
  if (!id) throw { code: "invalid_id", message: "id is required in open mode" };
  const extra = Object.keys(withoutUndefined(rejected));
  if (extra.length) throw invalid(`update_atlas cannot be combined with: ${extra.join(", ")}`);
  if (!atlas?.gen_cursor.trim()) throw invalid("update_atlas requires atlas with a nonblank gen_cursor");
  if (!idempotency_key?.trim()) throw { code: "invalid_idempotency_key", message: "update_atlas requires a nonblank idempotency_key" };
  const transaction = transactBoard(id, idempotency_key, "update_atlas", { atlas }, board => {
    const bound = board.atlas?.corpus_dir;
    if (bound?.trim() && bound !== atlas.corpus_dir) {
      throw { code: "atlas_corpus_mismatch", message: "atlas.corpus_dir differs from the board's recorded corpus" };
    }
  });
  if (!transaction.ok) return failure(transaction.error);
  const { board, event, deduped } = transaction.value;
  return success({ ...openedPayload(board, false), event_id: event.event_id, deduped });
}

server.tool(
  "bb_open",
  "Open an existing board without changing it (creation fields are then ignored), create a stable board ID, or list boards newest first (mode='list', optionally filtered by tag). Opening returns constraint IDs and outstanding work. With update_atlas=true, instead record new atlas metadata on an existing board (requires atlas and idempotency_key).",
  {
    mode: z.enum(["open", "list"]).optional(),
    id: z.string().optional(),
    task: z.string().optional(),
    constraints: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional().describe("Creation-time labels for later discovery; trimmed, lowercased, and deduplicated."),
    tag: z.string().optional().describe("List mode only: return boards carrying exactly this tag."),
    atlas: atlasSchema.optional(),
    update_atlas: z.boolean().optional()
      .describe("Acknowledge an audited corpus cursor on an existing board. The corpus_dir cannot change once set, and stale sources stay stale."),
    idempotency_key: z.string().optional().describe("Required with update_atlas; otherwise ignored."),
  },
  async ({ mode, id, task, constraints, tags, tag, atlas, update_atlas, idempotency_key }) => {
    try {
      if (update_atlas) return updateAtlas({ mode, id, atlas, idempotency_key, rejected: { task, constraints, tags, tag } });
      if (mode === "list") return success({ boards: listAllBlackboards(tag) });
      if (!id) throw { code: "invalid_id", message: "id is required in open mode" };
      const opened = openBoard({ id, task, constraints, tags, atlas });
      if (!opened.ok) return failure(opened.error);
      return success(openedPayload(opened.value.board, opened.value.created));
    } catch (error) { return failure(error); }
  },
);

server.tool(
  "bb_record",
  "Record a typed assertion (action='create', default) or apply action='challenge'|'withdraw'|'dispute'|'resolve' to an existing record_id atomically (record_id is required for non-create actions; disputing/withdrawing a decision's closure_basis automatically reopens dependent decisions).",
  {
    blackboard_id: z.string(),
    idempotency_key: z.string().min(1),
    action: z.enum(["create", "challenge", "withdraw", "dispute", "resolve"]).optional(),
    record_id: z.string().optional(),
    type: z.enum(["claim", "decision", "challenge", "resolution", "observation", "question", "handoff"]).optional()
      .describe("question: open item, closed with action='resolve'. handoff: session-boundary summary; explicitly link the key records needed for continuation via links or closure_basis."),
    standing: z.enum(STANDINGS).optional()
      .describe("Optional epistemic standing: established = verified from primary source; derived = computed or inferred; hypothesis = unconfirmed conjecture or theory."),
    content: z.string().optional(),
    target_ids: z.array(z.string()).optional(),
    anchors: z.array(z.string()).optional(),
    provenance: provenanceSchema.optional()
      .describe("Cite a relative corpus source_id with an exact quote or optional file_sha256 and locator, or an external HTTP(S), DOI, URN or arXiv identifier. External citations are declared only."),
    closure_basis: z.array(z.string()).optional()
      .describe("Authoritative premise record IDs supporting this claim, resolution, or decision; measured transitively by bb_check for basis support, stale-source reopen candidates, and DecisionGuard cascades."),
    evidence_refs: z.array(z.string()).optional(),
    links: z.array(linkSchema).optional(),
    constraint_ids: z.array(z.string()).optional()
      .describe("Positional IDs such as constraint_1 returned by bb_open (preferred), or exact constraint text."),
  },
  async input => {
    try {
      const action = input.action || "create";
      if (["create", "challenge", "resolve"].includes(action) && !input.content?.trim()) {
        throw { code: "invalid_record", message: `content is required for ${action}` };
      }
      if (action !== "create" && !input.record_id) {
        throw { code: "invalid_record", message: `record_id is required for ${action}` };
      }
      const { source_id = "", file_sha256, locator } = input.provenance || {};
      if ((file_sha256 !== undefined || locator !== undefined) && !source_id.trim()) {
        throw { code: "invalid_provenance", message: "file_sha256 and locator require a nonblank source_id" };
      }
      if (file_sha256 !== undefined && classifySource(source_id) !== "local") {
        throw { code: "invalid_provenance", message: "file_sha256 applies only to local corpus files" };
      }
      const { blackboard_id, idempotency_key, action: _action, ...supplied } = input;
      const fields = withoutUndefined({
        ...supplied,
        provenance: supplied.provenance && withoutUndefined(supplied.provenance),
        links: supplied.links?.map(withoutUndefined),
      });
      const eventAction = action === "create" ? "record" : action;
      const transaction = transactBoard(
        blackboard_id,
        idempotency_key,
        eventAction,
        fields,
        board => {
          if (action !== "create" && !board.records.some(record => record.id === input.record_id)) {
            throw { code: "not_found", message: `Record not found: ${input.record_id}` };
          }
          const ids = new Set(board.records.map(record => record.id));
          for (const dependency of [...(input.closure_basis || []), ...(input.links || []).map(link => link.target_id)]) {
            if (!ids.has(dependency)) throw { code: "invalid_dependency", message: `Unknown dependency: ${dependency}` };
          }
        },
      );
      if (!transaction.ok) return failure(transaction.error);
      const { board, event, deduped } = transaction.value;
      const createdRecord = ["create", "challenge", "resolve"].includes(action)
        ? board.records.find(record => record.created_event_id === event.event_id) : undefined;
      return success({
        blackboard_id,
        event_id: event.event_id,
        revision: board.revision,
        record_id: ["create", "challenge", "resolve"].includes(action) ? createdRecord?.id : input.record_id,
        deduped,
        reopened_decisions: board.records.filter(record => record.reopened_by_event_id === event.event_id).map(record => record.id),
      });
    } catch (error) { return failure(error); }
  },
);

server.tool(
  "bb_links",
  "Measure unlinked shared anchors, disputes, reopened decisions, and orphan assertions.",
  { blackboard_id: z.string() },
  async ({ blackboard_id }) => {
    try {
      const board = requiredBoard(blackboard_id);
      const records = board.records.filter(activeEnough).sort((a, b) => a.id.localeCompare(b.id));
      const explicitlyLinked = new Set<string>();
      for (const record of board.records) {
        for (const link of record.links) {
          explicitlyLinked.add([record.id, link.target_id].sort().join("|"));
        }
      }
      const linkable = records.filter(record => !COORDINATION_TYPES.has(record.type));
      const pairs = [];
      for (let left = 0; left < linkable.length; left++) {
        for (let right = left + 1; right < linkable.length; right++) {
          const a = linkable[left];
          const b = linkable[right];
          const key = [a.id, b.id].sort().join("|");
          if (explicitlyLinked.has(key)) continue;
          const shared = [...new Set(a.anchors.filter(anchor => anchor && b.anchors.includes(anchor)))].sort();
          if (!shared.length) continue;
          const distinctSources = Boolean(a.provenance.source_id && b.provenance.source_id && a.provenance.source_id !== b.provenance.source_id);
          const distinctTargets = a.target_ids.slice().sort().join("|") !== b.target_ids.slice().sort().join("|");
          if (!distinctSources && !distinctTargets) continue;
          pairs.push({ record_a: a.id, record_b: b.id, shared_anchors: shared, distinct_sources: distinctSources, distinct_targets: distinctTargets });
        }
      }
      return success({
        blackboard_id,
        revision: board.revision,
        unlinked_shared_anchor_pairs: pairs,
        active_disputes: records.filter(record => record.status === "disputed").map(record => record.id),
        reopened_decisions: outstandingWork(board).reopened_decisions,
        orphan_assertions: board.records.filter(record => ["claim", "decision"].includes(record.type) && !record.anchors.length && !record.provenance.source_id).map(record => record.id),
      });
    } catch (error) { return failure(error); }
  },
);

server.tool(
  "bb_check",
  "Measure grounding, distinct-source support, source drift, constraint references, outstanding work, epistemic standing, decisions resting on hypotheses, and Atlas cursor state, without writing anything. Grounding is measured by the server: verified = quote found in its corpus file; declared = the agent says verified but the server could not check the quote (including external citations and hash-only matches); failed = source missing, changed since its recorded hash, outside the corpus, or lacking the quote, or marked failed by the agent; unknown = not claimed as verified. The aggregate grounding_status is supported when the remaining unknown assertions rest, through closure_basis only, entirely on verified quotes. stale_reopen_candidates are active decisions resting on changed or missing sources; they are not reopened automatically. The corpus is the board's atlas.corpus_dir, else BLACKBOARD_CORPUS_DIR. Questions and handoffs never affect aggregate grounding or support.",
  { blackboard_id: z.string(), atlas: atlasSchema.optional() },
  async ({ blackboard_id, atlas }) => {
    try {
      const board = requiredBoard(blackboard_id, inspectBoard);
      const { groundings, summary, staleness } = measureBoard(board);
      const evidence = board.records.map(record => {
        const measured = groundings.get(record)!;
        return {
          record_id: record.id,
          grounding: measured.grounding,
          check_reason: measured.check_reason,
          source_id: record.provenance.source_id,
          verification_status: record.provenance.verification_status,
          ...(measured.file_check ? { file_check: measured.file_check } : {}),
        };
      });
      const assertions = board.records.filter(record => !COORDINATION_TYPES.has(record.type));
      const targetIds = [...new Set(assertions.flatMap(record => record.target_ids))].sort();
      const has = (records: BlackboardRecord[], grounding: Grounding) =>
        records.some(record => groundings.get(record)!.grounding === grounding);
      const sources = (records: BlackboardRecord[], grounding: Grounding) => [...new Set(records
        .filter(record => record.status !== "disputed" && record.status !== "withdrawn" && groundings.get(record)!.grounding === grounding)
        .map(record => grounding === "verified" ? (groundings.get(record)!.canonical_source || record.provenance.source_id) : record.provenance.source_id))].sort();
      const support = targetIds.map(targetId => {
        const records = assertions.filter(record => record.target_ids.includes(targetId) && activeEnough(record));
        const verified = sources(records, "verified");
        const declared = sources(records, "declared");
        return {
          target_id: targetId,
          verified_source_ids: verified,
          declared_source_ids: declared,
          distinct_source_count: verified.length,
          support_status: verified.length ? "verified"
            : has(records, "failed") ? "failed" : declared.length ? "declared" : "unknown",
        };
      });
      const verifiedSources = sources(assertions, "verified");
      const declaredSources = sources(assertions, "declared");
      const knownConstraints = new Set(board.constraints.flatMap((text, index) => [`constraint_${index + 1}`, text]));
      const byStanding = Object.fromEntries(STANDINGS.map(standing => {
        const recordIds = board.records
          .filter(record => record.status === "active" && record.standing === standing).map(record => record.id);
        return [standing, { count: recordIds.length, record_ids: recordIds }];
      }));
      return success({
        blackboard_id,
        revision: board.revision,
        ...summary,
        ...staleness,
        evidence,
        distinct_verified_sources: verifiedSources,
        distinct_verified_source_count: verifiedSources.length,
        distinct_declared_sources: declaredSources,
        distinct_declared_source_count: declaredSources.length,
        target_support: support,
        constraints: board.constraints.map((text, index) => {
          const constraintId = `constraint_${index + 1}`;
          return {
            constraint_id: constraintId,
            text,
            record_ids: board.records.filter(record => record.constraint_ids.includes(constraintId) || record.constraint_ids.includes(text)).map(record => record.id),
          };
        }),
        unmatched_constraint_ids: board.records.map(record => ({
          record_id: record.id,
          constraint_ids: record.constraint_ids.filter(id => !knownConstraints.has(id)),
        })).filter(item => item.constraint_ids.length),
        ...outstandingWork(board),
        by_standing: byStanding,
        decisions_with_hypothesis_basis: decisionsWithHypothesisBasis(board),
        atlas: {
          recorded: board.atlas,
          provided: atlas || null,
          cursor_matches: board.atlas && atlas ? board.atlas.gen_cursor === atlas.gen_cursor : null,
          corpus_matches: board.atlas && atlas ? board.atlas.corpus_dir === atlas.corpus_dir : null,
        },
      });
    } catch (error) { return failure(error); }
  },
);

server.tool(
  "bb_packet",
  "Return an immutable full snapshot or a dependency-closed filtered snapshot at one revision.",
  { blackboard_id: z.string(), record_ids: z.array(z.string()).optional() },
  async ({ blackboard_id, record_ids }) => {
    try {
      const board = requiredBoard(blackboard_id);
      const byId = new Map(board.records.map(record => [record.id, record]));
      let records = board.records;
      if (record_ids) {
        const selected = new Set<string>();
        for (const id of record_ids) {
          if (!byId.has(id)) throw { code: "not_found", message: `Record not found: ${id}` };
          selected.add(id);
        }
        let changed = true;
        while (changed) {
          changed = false;
          for (const record of board.records) {
            const referenced = [...record.closure_basis, ...record.links.map(link => link.target_id)];
            if (selected.has(record.id)) {
              for (const id of referenced) {
                if (!byId.has(id)) throw { code: "invalid_dependency", message: `Unknown dependency: ${id}` };
                if (!selected.has(id)) { selected.add(id); changed = true; }
              }
            } else if (record.target_ids.some(id => selected.has(id))) {
              selected.add(record.id);
              changed = true;
            }
          }
        }
        records = board.records.filter(record => selected.has(record.id));
      }
      const snapshot = structuredClone({ ...board, records });
      return success({
        blackboard_id,
        revision: board.revision,
        immutable: true,
        packet_id: boardDigest(snapshot),
        snapshot,
      });
    } catch (error) { return failure(error); }
  },
);

server.tool(
  "bb_export",
  "Write escaped interactive HTML and revision receipts inside the board exports directory.",
  { blackboard_id: z.string(), filename: z.string().optional() },
  async ({ blackboard_id, filename }) => {
    try {
      if (filename && (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}\.html$/i.test(filename) || filename.includes(".."))) {
        throw { code: "invalid_export_path", message: "filename must be a simple .html filename" };
      }
      // Measured before taking the lock, because hashing large sources would block writers.
      const measuredBoard = requiredBoard(blackboard_id);
      const measurement = measureBoard(measuredBoard);
      const exported = exportBoard(blackboard_id, (board, exportDir) => {
        const htmlName = filename || `blackboard-r${board.revision}.html`;
        const rendered = board.last_event_id === measuredBoard.last_event_id
          ? renderBlackboardExportHtml(measuredBoard, measurement)
          : renderBlackboardExportHtml(board, measureBoard(board));
        const digest = boardDigest(board);
        const htmlPath = join(exportDir, htmlName);
        const receiptJsonPath = join(exportDir, "receipt.json");
        const receiptMarkdownPath = join(exportDir, "receipt.md");
        atomicWrite(htmlPath, rendered.html);
        atomicWrite(receiptJsonPath, JSON.stringify({
          schema_version: board.schema_version,
          blackboard_id,
          revision: board.revision,
          last_event_id: board.last_event_id,
          records: board.records.length,
          links: rendered.counts.edges,
          sha256: digest,
          html: htmlName,
        }, null, 2));
        atomicWrite(receiptMarkdownPath, `# Blackboard receipt\n\n- Board: ${blackboard_id}\n- Revision: ${board.revision}\n- Last event: ${board.last_event_id}\n- Records: ${board.records.length}\n- Links: ${rendered.counts.edges}\n- SHA-256: ${digest}\n- HTML: ${htmlName}\n`);
        return success({
          blackboard_id,
          revision: board.revision,
          html_path: htmlPath,
          receipt_md_path: receiptMarkdownPath,
          receipt_json_path: receiptJsonPath,
          sha256: digest,
        });
      });
      if (!exported.ok) return failure(exported.error);
      return exported.value;
    } catch (error) { return failure(error); }
  },
);

async function main() {
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, error: publicError(error, "server_error") }));
  process.exit(1);
});
