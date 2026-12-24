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

export type Scalar = number | string;

/** A named value a fact states, and the line of its source it was read from. */
export interface TrackedValue {
  name: string;
  is: Scalar;
  /** The source line holding the value, as it read at the last check */
  line?: string;
  /** Pattern that finds that line again, with the value as its named group */
  pattern?: string;
}

/** A conclusion worked out from named values, re-run when they change. */
export interface Rule {
  /** e.g. "cart_total >= free_shipping_min" */
  expr: string;
  /** Values fixed by the question itself, e.g. { cart_total: 45 } */
  given?: Record<string, Scalar | boolean>;
  /** The result at the last run */
  is?: Scalar | boolean;
  /** What the entry says for each result: {"true": "...", "false": "..."}, or a template with {result} */
  says?: { true?: string; false?: string } | string;
  /** When the result is a date: a date from its inputs, whose style the answer is written in */
  date_like?: string;
}

export interface Revision {
  at: string;
  from: Scalar | boolean;
  to: Scalar | boolean;
  reason: string;
  content_before: string;
  label_before: string;
  /** For a value revision: the source line before and after */
  line_before?: string;
  line_after?: string;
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
  /** Reactive memory: the named value this fact states */
  value?: TrackedValue;
  /** Reactive memory: how this conclusion is worked out from named values */
  rule?: Rule;
  /** Reactive memory: changes made to this entry when its source or inputs changed */
  revisions?: Revision[];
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
