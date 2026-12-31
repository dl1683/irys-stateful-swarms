import { createHash } from "crypto";
import type {
  Blackboard,
  BlackboardEvent,
  BlackboardRecord,
  RecordStatus,
  RecordType,
  StoreError,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

const RECORD_TYPES = new Set<RecordType>(["claim", "decision", "challenge", "resolution", "observation"]);

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseLinks(value: unknown): BlackboardRecord["links"] {
  return Array.isArray(value) ? value.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const link = item as Record<string, unknown>;
    return typeof link.target_id === "string"
      ? [{ target_id: link.target_id, kind: String(link.kind || "related") }]
      : [];
  }) : [];
}

function nextRecordId(board: Blackboard): string {
  const id = `r${board.next_record_num}`;
  board.next_record_num++;
  return id;
}

function makeRecord(
  payload: Record<string, unknown>,
  event: BlackboardEvent,
  id: string,
  forcedType?: RecordType,
): BlackboardRecord {
  const rawType = String(payload.type || "observation") as RecordType;
  const type = forcedType || (RECORD_TYPES.has(rawType) ? rawType : "observation");
  const provenance = (payload.provenance || {}) as Record<string, unknown>;
  const verification = ["verified", "failed", "unknown"].includes(String(provenance.verification_status))
    ? String(provenance.verification_status) as BlackboardRecord["provenance"]["verification_status"]
    : "unknown";
  return {
    id,
    type,
    content: String(payload.content || ""),
    status: "active",
    target_ids: strings(payload.target_ids),
    anchors: strings(payload.anchors),
    provenance: {
      source_id: String(provenance.source_id || ""),
      quote: String(provenance.quote || ""),
      atlas_ptr: String(provenance.atlas_ptr || ""),
      verification_status: verification,
    },
    closure_basis: strings(payload.closure_basis),
    evidence_refs: strings(payload.evidence_refs),
    links: parseLinks(payload.links),
    constraint_ids: strings(payload.constraint_ids),
    created_event_id: event.event_id,
    updated_event_id: event.event_id,
  };
}

function reopenDecisions(board: Blackboard, event: BlackboardEvent): void {
  const byId = new Map(board.records.map(record => [record.id, record]));
  for (const decision of board.records) {
    if (decision.type !== "decision" || decision.status === "withdrawn" || decision.status === "reopened") continue;
    const invalidBasis = decision.closure_basis.some(id => {
      const status = byId.get(id)?.status;
      return status === "withdrawn" || status === "disputed";
    });
    if (invalidBasis) {
      decision.status = "reopened";
      decision.reopened_by_event_id = event.event_id;
      decision.updated_event_id = event.event_id;
    }
  }
}

function targetRecord(board: Blackboard, payload: Record<string, unknown>): BlackboardRecord {
  const id = String(payload.record_id || "");
  const record = board.records.find(item => item.id === id);
  if (!record) throw new Error(`Record not found: ${id}`);
  return record;
}

export function createBoard(payload: Record<string, unknown>, event: BlackboardEvent): Blackboard {
  const atlas = payload.atlas && typeof payload.atlas === "object"
    ? payload.atlas as Record<string, unknown>
    : null;
  return {
    schema_version: SCHEMA_VERSION,
    id: String(payload.id || ""),
    task: String(payload.task || ""),
    constraints: strings(payload.constraints),
    atlas: atlas ? {
      corpus_dir: String(atlas.corpus_dir || ""),
      gen_cursor: String(atlas.gen_cursor || ""),
    } : null,
    revision: event.revision,
    next_record_num: 1,
    records: [],
    created_at: event.created_at,
    updated_at: event.created_at,
    last_event_id: event.event_id,
  };
}

function isOpenChallenge(record: BlackboardRecord): boolean {
  return record.type === "challenge" && record.status !== "withdrawn" && record.status !== "resolved";
}

function challengesRecord(challenge: BlackboardRecord, targetId: string): boolean {
  return challenge.target_ids.includes(targetId)
    || challenge.links.some(link => link.target_id === targetId && link.kind === "challenges");
}

function reevaluateChallengedRecord(
  board: Blackboard,
  challenge: BlackboardRecord,
  event: BlackboardEvent,
): void {
  const challengedId = challenge.links.find(link => link.kind === "challenges")?.target_id
    || challenge.target_ids[0];
  const challenged = board.records.find(record => record.id === challengedId);
  if (!challenged || challenged.status !== "disputed") return;
  const hasOpenChallenge = board.records.some(record => record.id !== challenge.id
    && isOpenChallenge(record) && challengesRecord(record, challenged.id));
  challenged.status = hasOpenChallenge ? "disputed" : "active";
  challenged.updated_event_id = event.event_id;
}

export function applyEvent(board: Blackboard | null, event: BlackboardEvent): Blackboard {
  if (event.action === "open") {
    if (board) throw new Error("Duplicate open event");
    return createBoard(event.payload, event);
  }
  if (event.action === "legacy_migration") {
    return migrateLegacy(event.payload.snapshot, event);
  }
  if (!board) throw new Error("Event log has no opening snapshot");
  const next = structuredClone(board);
  next.revision = event.revision;
  next.updated_at = event.created_at;
  next.last_event_id = event.event_id;
  if (event.action === "record") {
    next.records.push(makeRecord(event.payload, event, nextRecordId(next)));
  } else if (event.action === "challenge") {
    const target = targetRecord(next, event.payload);
    const challenge = makeRecord(event.payload, event, nextRecordId(next), "challenge");
    challenge.target_ids = [target.id];
    challenge.links = [{ target_id: target.id, kind: "challenges" }];
    next.records.push(challenge);
    if (target.status !== "withdrawn") {
      target.status = "disputed";
      target.updated_event_id = event.event_id;
    }
  } else if (event.action === "withdraw" || event.action === "dispute") {
    const target = targetRecord(next, event.payload);
    if (event.action === "withdraw") {
      target.status = "withdrawn";
      target.updated_event_id = event.event_id;
      if (target.type === "challenge") {
        reevaluateChallengedRecord(next, target, event);
      }
    } else if (target.status !== "withdrawn") {
      target.status = "disputed";
      target.updated_event_id = event.event_id;
    }
  } else if (event.action === "resolve") {
    const target = targetRecord(next, event.payload);
    const resolution = makeRecord(event.payload, event, nextRecordId(next), "resolution");
    resolution.target_ids = [target.id];
    resolution.links = [{ target_id: target.id, kind: "resolves" }];
    next.records.push(resolution);
    target.status = "resolved";
    target.updated_event_id = event.event_id;
    if (target.type === "challenge") {
      reevaluateChallengedRecord(next, target, event);
    } else {
      for (const challenge of next.records) {
        if (isOpenChallenge(challenge) && challengesRecord(challenge, target.id)) {
          challenge.status = "resolved";
          challenge.updated_event_id = event.event_id;
        }
      }
    }
  }
  reopenDecisions(next, event);
  return next;
}

export function migrateLegacy(snapshot: unknown, event: BlackboardEvent): Blackboard {
  if (!snapshot || typeof snapshot !== "object") throw new Error("Legacy snapshot is not an object");
  const raw = snapshot as Record<string, unknown>;
  const version = Number(raw.schema_version || 1);
  if (version > SCHEMA_VERSION) throw new Error(`Unsupported schema_version: ${version}`);
  const base = createBoard({
    id: raw.id || raw.blackboard_id,
    task: raw.task || "",
    constraints: raw.constraints || [],
    atlas: raw.atlas || null,
  }, event);
  const entries = Array.isArray(raw.entries) ? raw.entries : Array.isArray(raw.records) ? raw.records : [];
  base.records = entries.flatMap((value, index): BlackboardRecord[] => {
    if (!value || typeof value !== "object") return [];
    const old = value as Record<string, unknown>;
    const source = (old.provenance || old.source || {}) as Record<string, unknown>;
    const oldStatus = String(old.status || "active");
    const status: RecordStatus = oldStatus === "retracted" || oldStatus === "superseded"
      ? "withdrawn"
      : (["active", "withdrawn", "disputed", "resolved", "reopened"].includes(oldStatus)
        ? oldStatus as RecordStatus : "active");
    const oldType = String(old.type || "observation");
    const type: RecordType = RECORD_TYPES.has(oldType as RecordType)
      ? oldType as RecordType : oldType === "observation" ? "observation" : "claim";
    const evidence = String(source.quote || source.evidence || "");
    const links = parseLinks(old.links);
    for (const [field, kind] of [
      ["supports_entries", "supports"],
      ["contradicts_entries", "contradicts"],
      ["supersedes_entries", "supersedes"],
      ["addresses_signals", "addresses"],
      ["opens_questions", "opens"],
    ] as const) {
      for (const target_id of strings(old[field])) links.push({ target_id, kind });
    }
    return [{
      id: String(old.id || `legacy_${index + 1}`),
      type,
      content: String(old.content || ""),
      status,
      target_ids: strings(old.target_ids),
      anchors: evidence ? [evidence] : strings(old.anchors),
      provenance: {
        source_id: String(source.source_id || source.document || ""),
        quote: evidence,
        atlas_ptr: String(source.atlas_ptr || ""),
        verification_status: "unknown",
      },
      closure_basis: strings(old.closure_basis),
      evidence_refs: strings(old.evidence_refs),
      links,
      constraint_ids: strings(old.constraint_ids),
      created_event_id: event.event_id,
      updated_event_id: event.event_id,
    }];
  });
  const migratedNext = base.records.reduce((next, record) => {
    const match = /^r(\d+)$/.exec(record.id);
    return match ? Math.max(next, Number(match[1]) + 1) : next;
  }, 1);
  const savedNext = Number(raw.next_record_num);
  base.next_record_num = Number.isSafeInteger(savedNext) && savedNext > 0
    ? Math.max(migratedNext, savedNext) : migratedNext;
  return base;
}

export function grounding(record: BlackboardRecord): "verified" | "failed" | "unknown" {
  if (record.provenance.verification_status === "failed") return "failed";
  if (record.provenance.verification_status !== "verified") return "unknown";
  return record.provenance.source_id && (record.provenance.quote || record.provenance.atlas_ptr)
    ? "verified" : "unknown";
}

export function boardDigest(board: Blackboard): string {
  return createHash("sha256").update(JSON.stringify(board)).digest("hex");
}

export function publicError(error: unknown, fallback = "store_error"): StoreError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    return { code: String(error.code), message: String(error.message) };
  }
  return { code: fallback, message: error instanceof Error ? error.message : String(error) };
}
