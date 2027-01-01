export const SCHEMA_VERSION = 3 as const;

export type RecordType = "claim" | "decision" | "challenge" | "resolution" | "observation" | "question" | "handoff";
export type RecordStanding = "established" | "derived" | "hypothesis";
export type RecordStatus = "active" | "withdrawn" | "disputed" | "resolved" | "reopened";
export type VerificationStatus = "verified" | "failed" | "unknown";

/** Measured at read time and never persisted; `verification_status` is only the agent's own declaration. */
export type Grounding = "verified" | "declared" | "failed" | "unknown";

/** Aggregate only: "supported" means every unverified assertion rests on a complete verified closure_basis. */
export type GroundingStatus = Grounding | "supported";

export type SupportTier = "verified" | "declared";

export interface LifecycleCollisions {
  superseded_active_records: string[];
  competing_decisions: string[];
  prior_active_handoffs: string[];
}

export interface ConstraintCoverage {
  constraint_id: string;
  text: string;
  /** All records referencing this constraint (preserved for backward compatibility). */
  record_ids: string[];
  /** Active non-coordination, non-hypothesis records referencing this constraint. */
  active_record_ids: string[];
}

/** Byte identity of a local source against its recorded hash; says nothing about the claim itself. */
export type FileStatus = "matched" | "changed" | "missing" | "unchecked";

export interface FileCheck {
  file_status: FileStatus;
  actual_sha256?: string;
}

export interface GroundingResult {
  grounding: Grounding;
  check_reason: string;
  canonical_source?: string;
  /** Present only for records that carry a file_sha256. */
  file_check?: FileCheck;
}

export interface GroundingSummary {
  grounding_status: GroundingStatus;
  supported_by_verified: string[];
  ungrounded_record_ids: string[];
}

export interface StaleRecord {
  record_id: string;
  source_id: string;
  locator?: string;
  expected_sha256: string;
  actual_sha256?: string;
  reason: "source_changed" | "source_missing";
}

export interface StalenessSummary {
  stale_records: StaleRecord[];
  historical_stale_records: StaleRecord[];
  stale_reopen_candidates: string[];
}

/** One read-time measurement of a board, shared by bb_check and bb_export. */
export interface BoardMeasurement {
  groundings: Map<BlackboardRecord, GroundingResult>;
  summary: GroundingSummary;
  staleness: StalenessSummary;
}

export interface Provenance {
  source_id: string;
  quote: string;
  atlas_ptr: string;
  verification_status: VerificationStatus;
  /** Both absent when omitted, so digests of boards without them stay stable. */
  file_sha256?: string;
  locator?: string;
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

export interface AtlasUpdatePayload {
  atlas: AtlasMetadata;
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
  action: "open" | "record" | "challenge" | "withdraw" | "dispute" | "resolve" | "update_atlas" | "legacy_migration";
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
