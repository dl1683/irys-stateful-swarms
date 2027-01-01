import { createHash } from "crypto";
import type {
  Blackboard,
  BlackboardEvent,
  BlackboardRecord,
  ConstraintCoverage,
  FileCheck,
  Grounding,
  GroundingResult,
  GroundingSummary,
  LifecycleCollisions,
  RecordStanding,
  RecordStatus,
  RecordType,
  StalenessSummary,
  StoreError,
  SupportTier,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

const RECORD_TYPES = new Set<RecordType>([
  "claim", "decision", "challenge", "resolution", "observation", "question", "handoff",
]);
export const EVENT_ACTIONS = new Set<BlackboardEvent["action"]>([
  "open", "record", "challenge", "withdraw", "dispute", "resolve", "update_atlas", "legacy_migration",
]);
// Frozen: v1/v2 snapshots must always replay with the mapping they were first migrated under.
const LEGACY_RECORD_TYPES = new Set<RecordType>(["claim", "decision", "challenge", "resolution", "observation"]);
// Coordination records organize work; they are not evidence and never affect aggregate measurements.
export const COORDINATION_TYPES = new Set<RecordType>(["question", "handoff"]);
export const STANDINGS = ["established", "derived", "hypothesis"] as const satisfies readonly RecordStanding[];

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function normalizeTags(value: unknown): string[] {
  return [...new Set(strings(value).map(tag => tag.trim().toLowerCase()).filter(Boolean))];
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
  const standing = STANDINGS.find(item => item === payload.standing);
  const { file_sha256, locator } = provenance;
  return {
    id,
    type,
    content: String(payload.content || ""),
    status: "active",
    ...(standing ? { standing } : {}),
    target_ids: strings(payload.target_ids),
    anchors: strings(payload.anchors),
    provenance: {
      source_id: String(provenance.source_id || ""),
      quote: String(provenance.quote || ""),
      atlas_ptr: String(provenance.atlas_ptr || ""),
      verification_status: verification,
      ...(typeof file_sha256 === "string" ? { file_sha256 } : {}),
      ...(typeof locator === "string" ? { locator } : {}),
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
  const records = board.records.filter(record => !COORDINATION_TYPES.has(record.type));
  const dependents = new Map<string, BlackboardRecord[]>();
  for (const record of records) {
    for (const id of new Set(record.closure_basis)) {
      const list = dependents.get(id);
      if (list) list.push(record);
      else dependents.set(id, [record]);
    }
  }
  // Keep initial invalid seeds separate from propagated dependents so directly
  // challenged/disputed decisions remain "disputed" instead of being overwritten to "reopened".
  const affected = new Set<BlackboardRecord>();
  const queue = records.filter(record =>
    record.status === "withdrawn" || record.status === "disputed" || record.status === "reopened"
  );
  for (let i = 0; i < queue.length; i++) {
    for (const dependent of dependents.get(queue[i].id) || []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }
  for (const decision of records) {
    if (decision.type !== "decision" || decision.status === "withdrawn" || decision.status === "reopened") continue;
    if (affected.has(decision)) {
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

function parseAtlas(value: unknown): Blackboard["atlas"] {
  if (!value || typeof value !== "object") return null;
  const atlas = value as Record<string, unknown>;
  return { corpus_dir: String(atlas.corpus_dir || ""), gen_cursor: String(atlas.gen_cursor || "") };
}

export function createBoard(payload: Record<string, unknown>, event: BlackboardEvent): Blackboard {
  const tags = normalizeTags(payload.tags);
  return {
    schema_version: SCHEMA_VERSION,
    id: String(payload.id || ""),
    task: String(payload.task || ""),
    constraints: strings(payload.constraints),
    ...(tags.length ? { tags } : {}),
    atlas: parseAtlas(payload.atlas),
    revision: event.revision,
    next_record_num: 1,
    records: [],
    created_at: event.created_at,
    updated_at: event.created_at,
    last_event_id: event.event_id,
  };
}

export function activeEnough(record: BlackboardRecord): boolean {
  return record.status !== "withdrawn" && record.status !== "resolved";
}

function isOpenChallenge(record: BlackboardRecord): boolean {
  return record.type === "challenge" && activeEnough(record);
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

export function applyEvent(
  board: Blackboard | null,
  event: BlackboardEvent,
  options: { inPlace?: boolean } = {},
): Blackboard {
  if (event.action === "open") {
    if (board) throw new Error("Duplicate open event");
    return createBoard(event.payload, event);
  }
  if (event.action === "legacy_migration") {
    return migrateLegacy(event.payload.snapshot, event);
  }
  if (!board) throw new Error("Event log has no opening snapshot");
  // Replay owns its board, so copying it for every event would make replay quadratic.
  const next = options.inPlace ? board : structuredClone(board);
  next.revision = event.revision;
  next.updated_at = event.created_at;
  next.last_event_id = event.event_id;
  if (event.action === "update_atlas") {
    const atlas = parseAtlas(event.payload.atlas);
    if (!atlas || !atlas.gen_cursor.trim()) throw new Error("Malformed update_atlas event");
    if (next.atlas?.corpus_dir.trim() && next.atlas.corpus_dir !== atlas.corpus_dir) {
      throw new Error("Atlas corpus_dir mismatch in event log");
    }
    // Returns early: acknowledging a corpus cursor must not trigger record transitions.
    next.atlas = atlas;
    return next;
  }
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
  } else {
    throw new Error(`Unknown event action: ${String(event.action)}`);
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
    const type: RecordType = LEGACY_RECORD_TYPES.has(oldType as RecordType)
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

const normalizeWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

const EXTERNAL_SCHEME = /^(?:https?:\/\/|doi:|urn:|arxiv:)/i;
// Anything shaped like a URI, including padded or incomplete forms of the accepted schemes.
const URI_LIKE = /^[\s\x00-\x1f\x7f]*(?:(?:https?|doi|urn|arxiv|file):|[a-z][a-z0-9+.-]*:\/\/)/i;
const MAX_ENCODING_DEPTH = 8;

/** True when a path has a `..` segment, raw or percent-encoded, or percent-encoding that cannot be trusted. */
function hasTraversal(path: string): boolean {
  if (/%(?![0-9a-f]{2})/i.test(path)) return true;
  let decoded = path;
  for (let depth = 0; depth < MAX_ENCODING_DEPTH; depth++) {
    if (decoded.split(/[\\/]/).includes("..")) return true;
    const next = decoded.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === decoded) return false;
    decoded = next;
  }
  return true;
}

/**
 * Classifies a source without any network or file access: a well-formed external citation, a local corpus
 * path, or a URI that is neither ("unsafe") and must fail closed.
 */
export function classifySource(sourceId: string): "local" | "external" | "unsafe" {
  if (!URI_LIKE.test(sourceId)) return "local";
  const scheme = EXTERNAL_SCHEME.exec(sourceId)?.[0];
  if (!scheme || /[\s\x00-\x1f\x7f-\x9f\\]/.test(sourceId)) return "unsafe";
  const rest = sourceId.slice(scheme.length);
  if (!rest || rest.startsWith("/")) return "unsafe";
  if (!scheme.endsWith("//")) return hasTraversal(rest) ? "unsafe" : "external";
  const authority = rest.split(/[/?#]/, 1)[0];
  if (!authority || authority.includes("@")) return "unsafe";
  try {
    if (!new URL(sourceId).hostname) return "unsafe";
  } catch {
    return "unsafe";
  }
  // The raw path is inspected because URL parsing silently resolves `..`.
  return hasTraversal(rest.slice(authority.length).split(/[?#]/, 1)[0]) ? "unsafe" : "external";
}

export type SourceProblem = "source_escape" | "source_missing" | "source_unreadable" | "source_too_large";

export interface CorpusFile {
  /** Identical for every alias of the same file. */
  key: string;
  path: string;
  canonical_source: string;
}

/** What one read of a file established. `text_problem` explains why requested text is absent. */
export interface SourceMeasurement {
  problem?: SourceProblem;
  sha256?: string;
  text?: string;
  text_problem?: "source_too_large" | "binary_source_unparsed";
}

export interface CorpusReader {
  resolve(sourceId: string): CorpusFile | { problem: SourceProblem };
  read(file: CorpusFile, want: { text: boolean; hash: boolean }): SourceMeasurement;
}

const needsText = (record: BlackboardRecord): boolean =>
  record.provenance.verification_status === "verified" && Boolean(record.provenance.quote.trim());

/** Grounding that needs no file, or null when only the source file can decide it. */
function ungroundedByFile(record: BlackboardRecord, hasCorpus: boolean): GroundingResult | null {
  const { source_id, quote, atlas_ptr, verification_status, file_sha256 } = record.provenance;
  if (verification_status === "failed") return { grounding: "failed", check_reason: "agent_marked_failed" };
  const unverified: GroundingResult = { grounding: "unknown", check_reason: "unverified" };
  if (verification_status !== "verified" || !source_id) return unverified;
  const kind = classifySource(source_id);
  if (kind === "external") return { grounding: "declared", check_reason: "external_source" };
  if (kind === "unsafe") return { grounding: "failed", check_reason: "source_escape" };
  if (!quote && !atlas_ptr && file_sha256 === undefined) return unverified;
  if (!hasCorpus) return { grounding: "declared", check_reason: "self_declared_no_corpus_check" };
  if (!quote.trim() && file_sha256 === undefined) return { grounding: "declared", check_reason: "no_quote_to_verify" };
  return null;
}

/** Grounds one record against its measured file. `text` is the measurement's text, already normalized. */
function groundAgainstFile(
  record: BlackboardRecord,
  measured: SourceMeasurement,
  text: string | undefined,
  canonicalSource?: string,
): GroundingResult {
  const expected = record.provenance.file_sha256;
  const { problem } = measured;
  if (problem) {
    const grounding = problem === "source_escape" || problem === "source_missing" ? "failed" : "declared";
    return { grounding, check_reason: problem };
  }
  if (expected !== undefined && measured.sha256 !== expected) return { grounding: "failed", check_reason: "source_changed" };
  if (text === undefined || !needsText(record)) {
    return { grounding: "declared", check_reason: expected !== undefined ? "file_hash_matched" : measured.text_problem! };
  }
  return text.includes(normalizeWhitespace(record.provenance.quote))
    ? { grounding: "verified", check_reason: "file_quote_verified", canonical_source: canonicalSource }
    : { grounding: "failed", check_reason: "quote_mismatch" };
}

function checkFile(expected: string, measured: SourceMeasurement): FileCheck {
  if (measured.problem) return { file_status: measured.problem === "source_missing" ? "missing" : "unchecked" };
  return { file_status: measured.sha256 === expected ? "matched" : "changed", actual_sha256: measured.sha256 };
}

/**
 * Grounds every record; a null corpus means none is available. Only a quote found in its source is ever
 * "verified". A recorded hash is measured whatever the agent declared.
 */
export function groundRecords(
  records: BlackboardRecord[],
  corpus: CorpusReader | null,
): Map<BlackboardRecord, GroundingResult> {
  const results = new Map<BlackboardRecord, GroundingResult>();
  const resolved = new Map<string, CorpusFile | { problem: SourceProblem }>();
  const byFile = new Map<string, { file: CorpusFile; records: BlackboardRecord[] }>();
  const settle = (record: BlackboardRecord, measured: SourceMeasurement, text?: string, canonicalSource?: string) => {
    const declared = ungroundedByFile(record, true);
    const against = groundAgainstFile(record, measured, text, canonicalSource);
    // An undeclared record stays unknown unless its recorded identity is contradicted.
    const result = !declared || declared.grounding === "unknown" && against.grounding === "failed" ? against : declared;
    const expected = record.provenance.file_sha256;
    results.set(record, expected === undefined ? result : { ...result, file_check: checkFile(expected, measured) });
  };
  for (const record of records) {
    const { source_id, file_sha256 } = record.provenance;
    const hashed = file_sha256 !== undefined;
    const known = ungroundedByFile(record, corpus !== null);
    if (known && !(hashed && corpus && source_id && classifySource(source_id) === "local")) {
      results.set(record, hashed ? { ...known, file_check: { file_status: "unchecked" } } : known);
      continue;
    }
    let file = resolved.get(source_id);
    if (!file) resolved.set(source_id, file = corpus!.resolve(source_id));
    if ("problem" in file) {
      settle(record, file);
    } else {
      const group = byFile.get(file.key);
      if (group) group.records.push(record);
      else byFile.set(file.key, { file, records: [record] });
    }
  }
  // Each file is read once and released before the next, however many records or aliases refer to it.
  for (const { file, records: group } of byFile.values()) {
    const measured = corpus!.read(file, {
      text: group.some(needsText),
      hash: group.some(record => record.provenance.file_sha256 !== undefined),
    });
    const text = measured.text === undefined ? undefined : normalizeWhitespace(measured.text);
    for (const record of group) settle(record, measured, text, file.canonical_source);
  }
  return results;
}

function directSupportTier(result: GroundingResult): SupportTier | null {
  if (result.grounding === "verified" && result.check_reason === "file_quote_verified") return "verified";
  if (result.grounding === "declared") return "declared";
  return null;
}

/**
 * Summarizes evidence grounding separately from epistemic standing.
 * Direct verified/declared records with acyclic existing closure_basis are never marked ungrounded purely due
 * to standing="hypothesis" or citing a resolved challenge. Unquoted records inherit verified-only or declared
 * support bottom-up through closure_basis only; cycles, missing refs, and failed/disputed/withdrawn leaves fail closed.
 */
export function summarizeGrounding(
  board: Blackboard,
  groundings: Map<BlackboardRecord, GroundingResult>,
): GroundingSummary {
  const records = board.records;
  const byId = new Map(records.map(record => [record.id, record]));
  const dependents = new Map<BlackboardRecord, BlackboardRecord[]>();
  const undecided = new Map<BlackboardRecord, number>();
  for (const record of records) {
    const basis = new Set(record.closure_basis);
    undecided.set(record, basis.size);
    for (const id of basis) {
      const dependency = byId.get(id);
      if (!dependency) continue; // Missing references never resolve, keeping dependents out of dagValid.
      const list = dependents.get(dependency);
      if (list) list.push(record);
      else dependents.set(dependency, [record]);
    }
  }
  const tiers = new Map<BlackboardRecord, SupportTier>();
  const exemptHypotheses = new Set<BlackboardRecord>();
  const ready = records.filter(record => !record.closure_basis.length);
  while (ready.length) {
    const record = ready.pop()!;
    const direct = groundings.get(record)!;
    const validNode = !COORDINATION_TYPES.has(record.type)
      && (record.status === "active" || record.status === "resolved")
      && direct.grounding !== "failed";
    if (validNode) {
      const own = directSupportTier(direct);
      const deps = [...new Set(record.closure_basis)].map(id => byId.get(id)!);
      if (record.status === "active" && own !== null) {
        // Non-failed resolved challenges cited by a directly grounded record do not poison its grounding;
        // resolved questions, failed premises, and ungrounded active premises still fail closed.
        const requiredDeps = deps.filter(dep =>
          !(dep.status === "resolved" && dep.type === "challenge" && groundings.get(dep)!.grounding !== "failed"));
        if (requiredDeps.every(dep => tiers.has(dep))) {
          const allVerified = own === "verified" && requiredDeps.every(dep => tiers.get(dep) === "verified");
          tiers.set(record, allVerified ? "verified" : "declared");
        }
      } else if (record.standing !== "hypothesis" && deps.length > 0 && deps.every(dep => tiers.has(dep))) {
        tiers.set(record, deps.every(dep => tiers.get(dep) === "verified") ? "verified" : "declared");
      } else if (
        record.status === "active"
        && record.standing === "hypothesis"
        && deps.every(dep => tiers.has(dep) || exemptHypotheses.has(dep))
      ) {
        // Isolated unquoted hypotheses live in open_hypotheses and cannot transmit evidence support.
        exemptHypotheses.add(record);
      }
    }
    for (const dependent of dependents.get(record) || []) {
      const remaining = undecided.get(dependent)! - 1;
      undecided.set(dependent, remaining);
      if (!remaining) ready.push(dependent);
    }
  }

  const counted = records.filter(record => !COORDINATION_TYPES.has(record.type) && activeEnough(record));
  const isUnknown = (record: BlackboardRecord) => groundings.get(record)!.grounding === "unknown";
  const isFailed = (record: BlackboardRecord) => groundings.get(record)!.grounding === "failed";

  const ungrounded = counted.filter(record => {
    if (record.status !== "active") return true; // disputed or reopened
    if (exemptHypotheses.has(record) || isFailed(record)) return false;
    return !tiers.has(record);
  });
  const supported = counted.filter(record =>
    record.status === "active" && isUnknown(record) && tiers.get(record) === "verified");
  const hasFailed = counted.some(isFailed);
  const hasDeclared = counted.some(record =>
    groundings.get(record)!.grounding === "declared"
    || (record.status === "active" && isUnknown(record) && tiers.get(record) === "declared"));
  const substantive = counted.filter(record => !exemptHypotheses.has(record));
  const ids = (list: BlackboardRecord[]) => [...new Set(list.map(record => record.id))];

  return {
    grounding_status: hasFailed ? "failed"
      : !substantive.length || ungrounded.length ? "unknown"
        : hasDeclared ? "declared"
          : supported.length ? "supported" : "verified",
    supported_by_verified: ids(supported),
    ungrounded_record_ids: ids(ungrounded),
  };
}

const SUPERSEDE_KINDS = new Set(["supersedes", "replaces", "obsoletes"]);
const CONFLICT_KINDS = new Set(["supersedes", "replaces", "obsoletes", "contradicts"]);

function normalizeAnchors(anchors: string[]): string[] {
  return [...new Set(anchors.map(anchor => anchor.trim().toLowerCase()).filter(Boolean))].sort();
}

export function measureLinks(board: Blackboard) {
  const records = board.records.filter(activeEnough).sort((a, b) => a.id.localeCompare(b.id));
  const explicitlyLinked = new Set<string>();
  for (const record of board.records) {
    for (const link of record.links) explicitlyLinked.add([record.id, link.target_id].sort().join("|"));
    for (const basisId of record.closure_basis) explicitlyLinked.add([record.id, basisId].sort().join("|"));
  }
  const linkable = records.filter(record => !COORDINATION_TYPES.has(record.type));
  const anchorsById = new Map(linkable.map(record => [record.id, normalizeAnchors(record.anchors)]));
  const pairs = [];
  for (let left = 0; left < linkable.length; left++) {
    for (let right = left + 1; right < linkable.length; right++) {
      const a = linkable[left];
      const b = linkable[right];
      const key = [a.id, b.id].sort().join("|");
      if (explicitlyLinked.has(key)) continue;
      const anchorsB = new Set(anchorsById.get(b.id)!);
      const shared = anchorsById.get(a.id)!.filter(anchor => anchorsB.has(anchor));
      if (!shared.length) continue;
      const srcA = a.provenance.source_id.trim();
      const srcB = b.provenance.source_id.trim();
      const distinctSources = Boolean(srcA || srcB) && srcA !== srcB;
      const distinctTargets = a.target_ids.slice().sort().join("|") !== b.target_ids.slice().sort().join("|");
      if (!distinctSources && !distinctTargets) continue;
      pairs.push({ record_a: a.id, record_b: b.id, shared_anchors: shared, distinct_sources: distinctSources, distinct_targets: distinctTargets });
    }
  }
  const byId = new Map(board.records.map(record => [record.id, record]));
  const consumed = new Set<string>();
  const queue: BlackboardRecord[] = [];
  for (const record of board.records) {
    const isSeed = (record.type === "decision" && (record.status === "active" || record.status === "reopened"))
      || ((record.type === "question" || record.type === "challenge") && activeEnough(record));
    if (isSeed) {
      consumed.add(record.id);
      queue.push(record);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    for (const id of [...current.closure_basis, ...current.links.map(link => link.target_id), ...current.target_ids]) {
      const next = byId.get(id);
      if (next && next.status !== "withdrawn" && !consumed.has(next.id)) {
        consumed.add(next.id);
        queue.push(next);
      }
    }
  }
  const unconsumed = board.records
    .filter(record => record.status === "active" && (record.type === "observation" || record.type === "claim") && !consumed.has(record.id))
    .map(record => record.id);
  return {
    unlinked_shared_anchor_pairs: pairs,
    active_disputes: records.filter(record => record.status === "disputed").map(record => record.id),
    reopened_decisions: outstandingWork(board).reopened_decisions,
    orphan_assertions: board.records.filter(record => ["claim", "decision"].includes(record.type) && !record.anchors.length && !record.provenance.source_id).map(record => record.id),
    unconsumed_assertions: unconsumed,
  };
}

export function openHypotheses(board: Blackboard): string[] {
  return board.records
    .filter(record => record.status === "active" && !COORDINATION_TYPES.has(record.type) && record.standing === "hypothesis")
    .map(record => record.id);
}

export function measureLifecycleCollisions(board: Blackboard): LifecycleCollisions {
  const supersededIds = new Set<string>();
  for (const record of board.records) {
    if (record.status !== "active") continue;
    for (const link of record.links) {
      if (link.target_id !== record.id && SUPERSEDE_KINDS.has(link.kind.trim().toLowerCase())) {
        supersededIds.add(link.target_id);
      }
    }
  }
  const supersededActive = board.records
    .filter(record => activeEnough(record) && supersededIds.has(record.id))
    .map(record => record.id);

  const activeDecisions = board.records.filter(record => record.type === "decision" && record.status === "active");
  const competingIds = new Set<string>();
  for (let left = 0; left < activeDecisions.length; left++) {
    for (let right = left + 1; right < activeDecisions.length; right++) {
      const a = activeDecisions[left];
      const b = activeDecisions[right];
      const abLinkKinds = [
        ...a.links.filter(link => link.target_id === b.id).map(link => link.kind.trim().toLowerCase()),
        ...b.links.filter(link => link.target_id === a.id).map(link => link.kind.trim().toLowerCase()),
      ];
      const hasConflict = abLinkKinds.some(kind => CONFLICT_KINDS.has(kind));
      const composed = a.closure_basis.includes(b.id) || b.closure_basis.includes(a.id)
        || abLinkKinds.some(kind => !CONFLICT_KINDS.has(kind));
      const sameGlobalScope = !a.target_ids.length && !b.target_ids.length;
      const sharesTarget = a.target_ids.some(id => b.target_ids.includes(id));
      const anchorsB = new Set(normalizeAnchors(b.anchors));
      const sharesAnchor = normalizeAnchors(a.anchors).some(anchor => anchorsB.has(anchor));
      if (hasConflict || (!composed && (sameGlobalScope || sharesTarget || sharesAnchor))) {
        competingIds.add(a.id);
        competingIds.add(b.id);
      }
    }
  }
  const competingDecisions = activeDecisions.filter(record => competingIds.has(record.id)).map(record => record.id);
  const priorActiveHandoffs = board.records
    .filter(record => record.type === "handoff" && activeEnough(record))
    .slice(0, -1)
    .map(record => record.id);

  return {
    superseded_active_records: supersededActive,
    competing_decisions: competingDecisions,
    prior_active_handoffs: priorActiveHandoffs,
  };
}

export function measureConstraints(board: Blackboard): {
  constraints: ConstraintCoverage[];
  uncovered_constraint_ids: string[];
} {
  const covers = (record: BlackboardRecord) =>
    record.status === "active" && !COORDINATION_TYPES.has(record.type) && record.standing !== "hypothesis";
  const constraints = board.constraints.map((text, index) => {
    const constraintId = `constraint_${index + 1}`;
    const matching = board.records.filter(record =>
      record.constraint_ids.includes(constraintId) || record.constraint_ids.includes(text));
    return {
      constraint_id: constraintId,
      text,
      record_ids: matching.map(record => record.id),
      active_record_ids: matching.filter(covers).map(record => record.id),
    };
  });
  return {
    constraints,
    uncovered_constraint_ids: constraints.filter(item => !item.active_record_ids.length).map(item => item.constraint_id),
  };
}

/** Confirmed drift from recorded hashes, and the active decisions resting on it. Advisory: nothing is reopened. */
export function measureStaleness(
  board: Blackboard,
  groundings: Map<BlackboardRecord, GroundingResult>,
): StalenessSummary {
  const records = board.records.filter(record => !COORDINATION_TYPES.has(record.type));
  const allStale = records.filter(record =>
    ["changed", "missing"].includes(groundings.get(record)!.file_check?.file_status || ""));
  const dependents = new Map<string, BlackboardRecord[]>();
  for (const record of records) {
    for (const id of new Set(record.closure_basis)) {
      const list = dependents.get(id);
      if (list) list.push(record);
      else dependents.set(id, [record]);
    }
  }
  // Follow ALL stale sources (including resolved/withdrawn) and inactive intermediates:
  // closing a stale record must never hide an un-updated active decision that still depends on it.
  const affected = new Set(allStale);
  for (const record of affected) {
    for (const dependent of dependents.get(record.id) || []) affected.add(dependent);
  }
  const toRow = (record: BlackboardRecord) => {
    const { source_id, locator, file_sha256 } = record.provenance;
    const { file_status, actual_sha256 } = groundings.get(record)!.file_check!;
    return {
      record_id: record.id,
      source_id,
      ...(locator !== undefined ? { locator } : {}),
      expected_sha256: file_sha256!,
      ...(actual_sha256 !== undefined ? { actual_sha256 } : {}),
      reason: (file_status === "missing" ? "source_missing" : "source_changed") as "source_missing" | "source_changed",
    };
  };
  return {
    stale_records: allStale.filter(activeEnough).map(toRow),
    historical_stale_records: allStale.filter(record => !activeEnough(record)).map(toRow),
    stale_reopen_candidates: [...new Set(records
      .filter(record => record.type === "decision" && record.status === "active" && affected.has(record))
      .map(record => record.id))],
  };
}

export function outstandingWork(board: Blackboard) {
  const open = (type: RecordType) => board.records
    .filter(record => record.type === type && activeEnough(record)).map(record => record.id);
  return {
    open_questions: open("question"),
    handoffs: open("handoff"),
    unresolved_challenges: open("challenge"),
    reopened_decisions: board.records
      .filter(record => record.type === "decision" && record.status === "reopened").map(record => record.id),
  };
}

export function decisionsWithHypothesisBasis(board: Blackboard): string[] {
  const byId = new Map(board.records.map(record => [record.id, record]));
  return board.records.filter(decision => {
    if (decision.type !== "decision" || decision.status !== "active") return false;
    const visited = new Set<string>();
    const pending = [...decision.closure_basis];
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const record = byId.get(id);
      if (!record) continue; // Legacy boards may reference records that never existed.
      if (record.status === "active" && record.standing === "hypothesis") return true;
      pending.push(...record.closure_basis);
    }
    return false;
  }).map(record => record.id);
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
