import type { Blackboard, Document, Entry, EntrySource, Signal } from "./types.js";

const VALID_ENTRY_TYPES = new Set<Entry["type"]>([
  "observation",
  "analysis",
  "calculation",
  "strategy",
  "gap",
  "contradiction",
]);

const VALID_ENTRY_STATUSES = new Set<Entry["status"]>([
  "active",
  "disputed",
  "superseded",
  "retracted",
]);

const VALID_SIGNAL_TYPES = new Set<Signal["type"]>([
  "question",
  "convergence_gap",
  "contradiction_resolution",
  "source_gap",
]);

const VALID_SIGNAL_PRIORITIES = new Set<Signal["priority"]>([
  "low",
  "medium",
  "high",
  "critical",
]);

const VALID_SIGNAL_STATUSES = new Set<Signal["status"]>([
  "open",
  "addressed",
  "expired",
]);

function strArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === "string");
}

function normalizeSource(raw: unknown): EntrySource | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const document = typeof s.document === "string" ? s.document : "";
  const section = typeof s.section === "string" ? s.section : "";
  const evidence = typeof s.evidence === "string" ? s.evidence : "";
  if (!document && !section && !evidence) return null;
  return { document, section, evidence };
}

function normalizeEntry(raw: unknown): Entry | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;

  const rawType = typeof e.type === "string" ? e.type : "observation";
  const type: Entry["type"] = VALID_ENTRY_TYPES.has(rawType as Entry["type"])
    ? (rawType as Entry["type"])
    : "observation";

  const rawStatus = typeof e.status === "string" ? e.status : "active";
  const status: Entry["status"] = VALID_ENTRY_STATUSES.has(rawStatus as Entry["status"])
    ? (rawStatus as Entry["status"])
    : "active";

  // Python swarm snapshots store created_by as { worker_id, description, iteration }
  let createdBy = "agent";
  let iteration = typeof e.iteration === "number" ? e.iteration : 0;
  if (typeof e.created_by === "string") {
    createdBy = e.created_by;
  } else if (e.created_by && typeof e.created_by === "object") {
    const cb = e.created_by as Record<string, unknown>;
    if (typeof cb.worker_id === "string") createdBy = cb.worker_id;
    if (typeof cb.iteration === "number" && e.iteration === undefined) {
      iteration = cb.iteration;
    }
  }

  const content = typeof e.content === "string" ? e.content : "";
  const label = typeof e.label === "string" && e.label.trim()
    ? e.label.trim()
    : content.slice(0, 60).trim();

  const confidence = typeof e.confidence === "number" && Number.isFinite(e.confidence)
    ? Math.max(0, Math.min(1, e.confidence))
    : 0.7;

  return {
    id: typeof e.id === "string" ? e.id : "",
    type,
    label,
    content,
    source: normalizeSource(e.source),
    confidence,
    status,
    tags: strArray(e.tags),
    created_by: createdBy,
    iteration,
    opens_questions: strArray(e.opens_questions),
    // Support both MCP (`*_entries`) and Python swarm (`supports`/`contradicts`/`supersedes`) field names
    supports_entries: strArray(e.supports_entries ?? e.supports),
    contradicts_entries: strArray(e.contradicts_entries ?? e.contradicts),
    supersedes_entries: strArray(e.supersedes_entries ?? e.supersedes),
    addresses_signals: strArray(e.addresses_signals),
  };
}

function normalizeSignal(raw: unknown): Signal | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;

  const rawType = typeof s.type === "string" ? s.type : "question";
  const type: Signal["type"] = VALID_SIGNAL_TYPES.has(rawType as Signal["type"])
    ? (rawType as Signal["type"])
    : "question";

  const rawPriority = typeof s.priority === "string" ? s.priority : "medium";
  const priority: Signal["priority"] = VALID_SIGNAL_PRIORITIES.has(rawPriority as Signal["priority"])
    ? (rawPriority as Signal["priority"])
    : "medium";

  const rawStatus = typeof s.status === "string" ? s.status : "open";
  const status: Signal["status"] = VALID_SIGNAL_STATUSES.has(rawStatus as Signal["status"])
    ? (rawStatus as Signal["status"])
    : "open";

  return {
    id: typeof s.id === "string" ? s.id : "",
    type,
    content: typeof s.content === "string" ? s.content : "",
    origin_entry: typeof s.origin_entry === "string" ? s.origin_entry : "",
    priority,
    status,
    addressed_by: typeof s.addressed_by === "string" ? s.addressed_by : null,
    iteration_created: typeof s.iteration_created === "number" ? s.iteration_created : 0,
  };
}

function normalizeDocument(raw: unknown, index: number): Document | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const readStatusRaw = typeof d.read_status === "string" ? d.read_status : "unread";
  const readStatus: Document["read_status"] =
    readStatusRaw === "fully_read" || readStatusRaw === "partially_read"
      ? readStatusRaw
      : "unread";

  return {
    id: typeof d.id === "string" && d.id ? d.id : `doc_${index + 1}`,
    name: typeof d.name === "string" ? d.name : `doc_${index + 1}`,
    text: typeof d.text === "string" ? d.text : "",
    // Python swarm snapshots store `headings` instead of `sections`
    sections: strArray(d.sections ?? d.headings),
    sections_read: strArray(d.sections_read),
    read_status: readStatus,
  };
}

/**
 * Normalize either a native Blackboard MCP `state.json` or a Python swarm
 * `blackboard_iter_*.json` snapshot into the canonical MCP `Blackboard` shape.
 */
export function normalizeBlackboard(raw: unknown, fallbackId = "external"): Blackboard {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid blackboard payload: expected JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const entries = Array.isArray(obj.entries)
    ? obj.entries.map(normalizeEntry).filter((e): e is Entry => e !== null)
    : [];
  const signals = Array.isArray(obj.signals)
    ? obj.signals.map(normalizeSignal).filter((s): s is Signal => s !== null)
    : [];
  const documents = Array.isArray(obj.documents)
    ? obj.documents.map((d, i) => normalizeDocument(d, i)).filter((d): d is Document => d !== null)
    : [];

  const meta: Record<string, unknown> =
    obj.metadata && typeof obj.metadata === "object"
      ? { ...(obj.metadata as Record<string, unknown>) }
      : {};
  if (typeof obj.total_tokens_used === "number") meta.total_tokens_used = obj.total_tokens_used;
  if (typeof obj.token_budget === "number") meta.token_budget = obj.token_budget;

  const now = new Date().toISOString();
  return {
    id: typeof obj.id === "string" && obj.id ? obj.id : fallbackId,
    task:
      typeof obj.task === "string"
        ? obj.task
        : typeof obj.task_instruction === "string"
          ? obj.task_instruction
          : "",
    iteration: typeof obj.iteration === "number" ? obj.iteration : 0,
    entries,
    signals,
    documents,
    metadata: meta,
    created_at: typeof obj.created_at === "string" ? obj.created_at : now,
    updated_at: typeof obj.updated_at === "string" ? obj.updated_at : now,
  };
}
