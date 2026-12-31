export const SCHEMA_VERSION = 3 as const;

export type RecordType = "claim" | "decision" | "challenge" | "resolution" | "observation" | "question" | "handoff";
export type RecordStanding = "established" | "derived" | "hypothesis";
export type RecordStatus = "active" | "withdrawn" | "disputed" | "resolved" | "reopened";
export type VerificationStatus = "verified" | "failed" | "unknown";

/** Measured at read time and never persisted; `verification_status` is only the agent's own declaration. */
export type Grounding = "verified" | "declared" | "failed" | "unknown";

export interface GroundingResult {
  grounding: Grounding;
  check_reason: string;
  canonical_source?: string;
}

export interface Provenance {
  source_id: string;
  quote: string;
  atlas_ptr: string;
  verification_status: VerificationStatus;
}

export interface RecordLink {
  target_id: string;
  kind: string;
}

export interface BlackboardRecord {
  id: string;
  type: RecordType;
  content: string;
  status: RecordStatus;
  /** Absent when unspecified; never serialized as undefined. */
  standing?: RecordStanding;
  target_ids: string[];
  anchors: string[];
  provenance: Provenance;
  closure_basis: string[];
  evidence_refs: string[];
  links: RecordLink[];
  constraint_ids: string[];
  created_event_id: string;
  updated_event_id: string;
  reopened_by_event_id?: string;
}

export interface AtlasMetadata {
  corpus_dir: string;
  gen_cursor: string;
}

export interface Blackboard {
  schema_version: typeof SCHEMA_VERSION;
  id: string;
  task: string;
  constraints: string[];
  /** Absent when empty so digests of untagged boards stay stable. */
  tags?: string[];
  atlas: AtlasMetadata | null;
  revision: number;
  next_record_num: number;
  records: BlackboardRecord[];
  created_at: string;
  updated_at: string;
  last_event_id: string;
}

export interface BlackboardEvent {
  event_id: string;
  revision: number;
  idempotency_key: string;
  action: "open" | "record" | "challenge" | "withdraw" | "dispute" | "resolve" | "legacy_migration";
  request_hash: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface StoreError {
  code: string;
  message: string;
}

export type StoreResult<T> = { ok: true; value: T } | { ok: false; error: StoreError };

export interface Transaction {
  board: Blackboard;
  event: BlackboardEvent;
  deduped: boolean;
}
