export interface EntrySource {
  document: string;
  section: string;
  evidence: string;
}

export type WitnessKind = "source" | "file" | "url";
export type WitnessState = "holds" | "broken" | "unreachable" | "unchecked";

export interface Witness {
  kind: WitnessKind;
  /** source: document id; file: path relative to the project; url: http(s) URL */
  target: string;
  /** Text that must still be present (whitespace- and case-insensitive). If absent, the fingerprint is compared instead. */
  expect?: string;
  /** sha256 of the normalized target content when the witness was attached (used when expect is absent) */
  fingerprint?: string;
  /** Source lines that carry the numbers and names the entry states, as they read when attached. Each must still be there. */
  pins?: string[];
  /** Project files the entry names, watched alongside the target: each of their pinned lines must still be there. */
  also?: Array<{ target: string; pins: string[] }>;
  state: WitnessState;
  attached_at: string;
  last_checked_at?: string;
  checks: number;
  /** Human-readable note from the last check, e.g. why it broke */
  detail?: string;
}

export interface EntryRisk {
  /** The stale, superseded or retracted entries this one rested on */
  lost: string[];
  reason: string;
  at: string;
  /** True when the path to a lost fact runs through an inferred (not stated) link */
  probable?: boolean;
}

export interface Entry {
  id: string;
  type: "observation" | "analysis" | "calculation" | "strategy" | "gap";
  label: string;
  content: string;
  source: EntrySource | null;
  confidence: number;
  status: "active" | "disputed" | "superseded" | "retracted" | "stale" | "at_risk";
  tags: string[];
  created_by: string;
  iteration: number;
  opens_questions: string[];
  supports_entries: string[];
  contradicts_entries: string[];
  supersedes_entries: string[];
  addresses_signals: string[];
  /** Live Witness: when this entry was recorded */
  observed_at?: string;
  /** Live Witness: entries this one rests on (stated by the agent) */
  derived_from?: string[];
  /** Live Witness: entries this one probably rests on (inferred from mentions and shared anchors) */
  inferred_from?: string[];
  witness?: Witness;
  risk?: EntryRisk;
  /** Status before Live Witness marked it at_risk, restored by bb_reaffirm */
  prior_status?: Entry["status"];
}

export interface Signal {
  id: string;
  type: "question" | "convergence_gap" | "contradiction_resolution" | "source_gap" | "reverification";
  content: string;
  origin_entry: string;
  priority: "low" | "medium" | "high" | "critical";
  status: "open" | "addressed" | "expired";
  addressed_by: string | null;
  iteration_created: number;
}

export interface Document {
  id: string;
  name: string;
  text: string;
  sections: string[];
  sections_read: string[];
  read_status: "unread" | "partially_read" | "fully_read";
  /** Live Witness: earlier versions of this document, newest last */
  versions?: Array<{ sha256: string; replaced_at: string; length: number }>;
}

export interface Blackboard {
  id: string;
  task: string;
  iteration: number;
  entries: Entry[];
  signals: Signal[];
  documents: Document[];
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface BbSummary {
  iteration: number;
  total_entries: number;
  active_entries: number;
  entry_types: Record<string, number>;
  open_signals: number;
  critical_signals: number;
  documents: number;
  documents_unread: number;
}
