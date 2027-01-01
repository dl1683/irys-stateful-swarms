import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { createHash, randomUUID } from "crypto";
import { hostname } from "os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import {
  applyEvent,
  classifySource,
  createBoard,
  EVENT_ACTIONS,
  groundRecords,
  measureStaleness,
  normalizeTags,
  outstandingWork,
  publicError,
  summarizeGrounding,
  type CorpusFile,
  type SourceMeasurement,
  type SourceProblem,
} from "./logic.js";
import type {
  Blackboard,
  BlackboardEvent,
  BoardMeasurement,
  StoreError,
  StoreResult,
  Transaction,
} from "./types.js";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_HASH_BYTES = 512 * 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const BINARY_SOURCE = /\.(pdf|docx|xlsx|pptx|png|jpe?g|webp|gif|mp3|wav|mp4|webm|zip)$/i;

class StoreFailure extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

interface LockHandle {
  path: string;
  token: string;
}

interface Recovery {
  board: Blackboard;
  events: BlackboardEvent[];
}

function rootDir(): string {
  if (process.env.BLACKBOARD_STORAGE_DIR?.trim()) {
    return resolve(process.env.BLACKBOARD_STORAGE_DIR.trim());
  }
  return resolve(process.env.BLACKBOARD_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd(), ".blackboard");
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function validateId(id: string): void {
  if (!ID_PATTERN.test(id)) throw new StoreFailure("invalid_id", "Invalid blackboard ID");
  if (RESERVED.test(id)) throw new StoreFailure("reserved_id", "Reserved Windows blackboard ID");
}

export function resolveBoardDir(id: string, options: { create?: boolean } = {}): StoreResult<string> {
  try {
    validateId(id);
    const root = rootDir();
    if (options.create) mkdirSync(root, { recursive: true });
    const candidate = resolve(root, id);
    if (!inside(resolve(root), candidate)) throw new StoreFailure("invalid_id", "Invalid blackboard path");
    if (existsSync(root)) {
      const realRoot = realpathSync(root);
      if (existsSync(candidate)) {
        if (lstatSync(candidate).isSymbolicLink()) {
          throw new StoreFailure("path_escape", "Blackboard path may not be a link or junction");
        }
        const realCandidate = realpathSync(candidate);
        if (!inside(realRoot, realCandidate)) {
          throw new StoreFailure("path_escape", "Blackboard path escapes the store root");
        }
        return { ok: true, value: realCandidate };
      }
      if (!inside(realRoot, resolve(realRoot, id))) {
        throw new StoreFailure("path_escape", "Blackboard path escapes the store root");
      }
    }
    if (options.create) {
      mkdirSync(candidate, { recursive: true });
      const realRoot = realpathSync(root);
      const realCandidate = realpathSync(candidate);
      if (!inside(realRoot, realCandidate)) {
        throw new StoreFailure("path_escape", "Blackboard path escapes the store root");
      }
      return { ok: true, value: realCandidate };
    }
    return { ok: true, value: candidate };
  } catch (error) {
    return { ok: false, error: publicError(error, "path_error") };
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, ms);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the process is dead; treat EPERM or any transient error as alive (fail-closed).
    return !(error && typeof error === "object" && "code" in error && error.code === "ESRCH");
  }
}

function createExclusiveAtomic(dir: string, targetPath: string, payload: string): void {
  const staging = join(dir, `.tmp.${process.pid}.${randomUUID()}`);
  writeFileSync(staging, payload, { flag: "wx", encoding: "utf8" });
  try {
    // Hard-link atomically publishes the complete payload or fails with EEXIST — zero partial/empty window.
    linkSync(staging, targetPath);
  } finally {
    try { unlinkSync(staging); } catch { /* best-effort */ }
  }
}

function staleLock(path: string): boolean {
  const info = lockInfo(path);
  return info !== null && info.stale;
}

function ownerIsStale(pid: unknown, ownerHost: unknown, createdAtMs: number): boolean {
  const sameHost = typeof ownerHost !== "string" || !ownerHost || ownerHost === hostname();
  if (sameHost && typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    // On the local host, only a provably dead PID is stale: a live/suspended
    // process can NEVER be taken over and later resume onto a new owner's lock.
    return !pidAlive(pid);
  }
  return Date.now() - createdAtMs >= LOCK_STALE_MS;
}

function lockInfo(path: string): { token: string; stale: boolean } | null {
  try {
    const raw = readFileSync(path, "utf8");
    let owner: { token?: unknown; pid?: unknown; hostname?: unknown; created_at?: unknown; createdAt?: unknown } = {};
    try {
      owner = JSON.parse(raw) as { token?: unknown; pid?: unknown; hostname?: unknown; created_at?: unknown; createdAt?: unknown };
    } catch {
      const mtime = statSync(path).mtimeMs;
      return { token: `corrupt_${Math.trunc(mtime)}`, stale: Date.now() - mtime >= LOCK_STALE_MS };
    }
    const rawToken = typeof owner.token === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(owner.token)
      ? owner.token
      : `anon_${Math.trunc(statSync(path).mtimeMs)}`;
    const parsed = Date.parse(String(owner.created_at || owner.createdAt || ""));
    const createdAt = Number.isFinite(parsed) ? parsed : statSync(path).mtimeMs;
    const stale = ownerIsStale(owner.pid, owner.hostname, createdAt);
    return { token: rawToken, stale };
  } catch {
    return null;
  }
}

function reclaimSlotStale(slotPath: string): boolean {
  try {
    const owner = JSON.parse(readFileSync(slotPath, "utf8")) as { pid?: unknown; hostname?: unknown; createdAt?: unknown };
    if (typeof owner.pid !== "number" || !Number.isInteger(owner.pid) || owner.pid <= 0
      || typeof owner.hostname !== "string" || !owner.hostname) {
      return false;
    }
    const parsedCreatedAt = Date.parse(String(owner.createdAt || ""));
    const createdAt = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : statSync(slotPath).mtimeMs;
    return ownerIsStale(owner.pid, owner.hostname, createdAt);
  } catch {
    // Slots are published atomically via hard-link; fail closed if temporarily unreadable or unparseable.
    return false;
  }
}

function tryReclaimStaleLock(dir: string, lockPath: string): void {
  const info = lockInfo(lockPath);
  if (!info || !info.stale) return;
  const deadToken = info.token;
  // Write-once monotonic reclaim slots keyed by deadToken: published atomically
  // via createExclusiveAtomic so a slot always carries complete owner metadata
  // and a live/suspended local slot owner is never taken over.
  let slotIndex = 0;
  let wonSlot: string | null = null;
  for (; slotIndex < 64; slotIndex++) {
    const slotPath = `${lockPath}.reclaim.${deadToken}.${slotIndex}`;
    try {
      createExclusiveAtomic(dir, slotPath, JSON.stringify({
        pid: process.pid, hostname: hostname(), deadToken, slotIndex, createdAt: new Date().toISOString(),
      }));
      wonSlot = slotPath;
      break;
    } catch (slotErr) {
      const code = slotErr && typeof slotErr === "object" && "code" in slotErr ? String(slotErr.code) : "";
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(code)) throw slotErr;
      // If the existing slot owner is still alive, yield without touching it.
      if (!reclaimSlotStale(slotPath)) return;
      // Owner of slotIndex is provably dead; advance monotonically to slotIndex + 1.
    }
  }
  if (!wonSlot) return;

  const current = lockInfo(lockPath);
  if (!current || !current.stale || current.token !== deadToken) {
    try { unlinkSync(wonSlot); } catch { /* best-effort */ }
    return;
  }
  const reclaimed = `${lockPath}.dead.${deadToken}.${process.pid}.${randomUUID()}`;
  try {
    renameSync(lockPath, reclaimed);
  } catch (reclaimError) {
    const code = reclaimError && typeof reclaimError === "object" && "code" in reclaimError ? String(reclaimError.code) : "";
    if (!["ENOENT", "EPERM", "EACCES", "EBUSY"].includes(code)) throw reclaimError;
    return;
  }
  try { unlinkSync(reclaimed); } catch (cleanupError) {
    const code = cleanupError && typeof cleanupError === "object" && "code" in cleanupError ? String(cleanupError.code) : "";
    if (code !== "ENOENT") throw cleanupError;
  }
  // Best-effort cleanup of write-once slots for this already-removed deadToken.
  try {
    const prefix = `.lock.reclaim.${deadToken}.`;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(prefix)) {
        try { unlinkSync(join(dir, name)); } catch { /* best-effort */ }
      }
    }
  } catch { /* best-effort */ }
}

function acquireLock(dir: string): LockHandle {
  const path = join(dir, ".lock");
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() <= deadline) {
    try {
      createExclusiveAtomic(dir, path, JSON.stringify({
        token, pid: process.pid, hostname: hostname(), created_at: new Date().toISOString(),
      }));
      return { path, token };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : "";
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(String(code))) throw error;
      if (staleLock(path)) {
        tryReclaimStaleLock(dir, path);
      }
      sleep(20);
    }
  }
  throw new StoreFailure("lock_timeout", "Timed out waiting for the blackboard lock");
}

function releaseLock(lock: LockHandle): void {
  try {
    const owner = JSON.parse(readFileSync(lock.path, "utf8")) as { token?: string };
    if (owner.token === lock.token) unlinkSync(lock.path);
  } catch { /* lock cleanup is best-effort after process failure */ }
}

function withLock<T>(dir: string, fn: () => T): T {
  const lock = acquireLock(dir);
  try {
    return fn();
  } finally {
    releaseLock(lock);
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function requestHash(payload: Record<string, unknown>): string {
  return createHash("sha256").update(canonical(payload)).digest("hex");
}

function appendEvent(dir: string, event: BlackboardEvent): void {
  const fd = openSync(join(dir, "events.jsonl"), "a");
  try {
    writeFileSync(fd, `${JSON.stringify(event)}\n`, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function atomicWrite(path: string, text: string): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let renamed = false;
  try {
    const fd = openSync(temporary, "wx");
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        renameSync(temporary, path);
        renamed = true;
        break;
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : "";
        if (!["EPERM", "EACCES", "EBUSY"].includes(String(code)) || attempt === 39) throw error;
        sleep(25);
      }
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temporary); } catch { /* temporary file already absent */ }
    }
  }
}

function saveSnapshot(dir: string, board: Blackboard): void {
  atomicWrite(join(dir, "state.json"), JSON.stringify(board, null, 2));
}

/** Reads the committed event prefix. Unless `readOnly`, an interrupted final append is also repaired on disk. */
function parseEvents(dir: string, readOnly: boolean): { events: BlackboardEvent[]; repaired: boolean } {
  const path = join(dir, "events.jsonl");
  if (!existsSync(path)) return { events: [], repaired: false };
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");
  const events: BlackboardEvent[] = [];
  const ids = new Set<string>();
  let repaired = false;
  let offset = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const isFinalEmpty = index === lines.length - 1 && line === "";
    if (isFinalEmpty) break;
    if (!line.trim()) throw new StoreFailure("event_log_corrupt", "Empty event log line");
    try {
      const event = JSON.parse(line) as BlackboardEvent;
      if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("event must be an object");
      if (typeof event.event_id !== "string" || !event.event_id.trim() || ids.has(event.event_id)) {
        throw new Error("invalid or duplicate event ID");
      }
      if (event.revision !== events.length + 1) throw new Error("non-monotonic revision");
      if (typeof event.action !== "string" || !EVENT_ACTIONS.has(event.action as BlackboardEvent["action"])) {
        throw new Error("unknown event action");
      }
      if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
        throw new Error("invalid event payload");
      }
      if (typeof event.idempotency_key !== "string" || typeof event.request_hash !== "string"
        || typeof event.created_at !== "string") {
        throw new Error("missing required event metadata");
      }
      if (event.action === "update_atlas") {
        const atlas = (event.payload as Record<string, unknown>).atlas as Record<string, unknown> | undefined;
        if (!atlas || typeof atlas !== "object" || Array.isArray(atlas)
          || typeof atlas.gen_cursor !== "string" || !atlas.gen_cursor.trim()
          || typeof atlas.corpus_dir !== "string") {
          throw new Error("malformed update_atlas payload");
        }
      }
      ids.add(event.event_id);
      events.push(event);
      offset += Buffer.byteLength(line) + 1;
    } catch (error) {
      if (index !== lines.length - 1) {
        throw new StoreFailure("event_log_corrupt", `Malformed committed event: ${error}`);
      }
      if (readOnly) break;
      truncateSync(path, offset);
      repaired = true;
      break;
    }
  }
  if (!readOnly && !repaired && raw && !raw.endsWith("\n")) {
    appendFileSync(path, "\n", "utf8");
    repaired = true;
  }
  return { events, repaired };
}

/**
 * Replays a board. By default this also repairs an interrupted append and persists legacy migration, so the
 * caller must hold the lock. With `readOnly` both happen in memory only and no lock is needed.
 */
function recover(dir: string, id: string, readOnly = false): Recovery | null {
  const statePath = join(dir, "state.json");
  // Checked before the log: writers commit events first, so an unlocked reader never sees state without them.
  const hasState = existsSync(statePath);
  const parsed = parseEvents(dir, readOnly);
  let events = parsed.events;
  if (!events.length) {
    if (!hasState) return null;
    let snapshot: unknown;
    try { snapshot = JSON.parse(readFileSync(statePath, "utf8")); }
    catch { throw new StoreFailure("snapshot_corrupt", "Blackboard snapshot is malformed"); }
    const version = Number((snapshot as Record<string, unknown>).schema_version || 1);
    if (version >= 3) throw new StoreFailure("missing_events", "Version 3 state requires an event log");
    if (version < 1 || version > 2) throw new StoreFailure("unsupported_schema", `Unsupported schema_version: ${version}`);
    const event: BlackboardEvent = {
      event_id: randomUUID(),
      revision: 1,
      idempotency_key: `legacy-migration-${randomUUID()}`,
      action: "legacy_migration",
      request_hash: requestHash({ snapshot }),
      payload: { snapshot: snapshot as Record<string, unknown> },
      created_at: new Date().toISOString(),
    };
    if (!readOnly) appendEvent(dir, event);
    events = [event];
  }
  let board: Blackboard | null = null;
  // Clone each event (not the growing board) so replayed records never alias the returned events.
  for (const event of events) board = applyEvent(board, structuredClone(event), { inPlace: true });
  if (!board || board.id !== id) throw new StoreFailure("snapshot_corrupt", "Blackboard identity mismatch");
  if (readOnly) return { board, events };
  if (parsed.repaired || events[0].action === "legacy_migration" && !existsSync(statePath)) {
    saveSnapshot(dir, board);
  }
  if (events[0].action === "legacy_migration") saveSnapshot(dir, board);
  return { board, events };
}

function newEvent(
  board: Blackboard | null,
  action: BlackboardEvent["action"],
  idempotencyKey: string,
  payload: Record<string, unknown>,
  reqHash = requestHash(payload),
): BlackboardEvent {
  return {
    event_id: randomUUID(),
    revision: (board?.revision || 0) + 1,
    idempotency_key: idempotencyKey,
    action,
    request_hash: reqHash,
    payload: structuredClone(payload),
    created_at: new Date().toISOString(),
  };
}

export function openBoard(input: {
  id: string;
  task?: string;
  constraints?: string[];
  tags?: string[];
  atlas?: { corpus_dir: string; gen_cursor: string } | null;
}): StoreResult<{ board: Blackboard; event: BlackboardEvent; created: boolean }> {
  const resolved = resolveBoardDir(input.id, { create: true });
  if (!resolved.ok) return resolved;
  try {
    return {
      ok: true,
      value: withLock(resolved.value, () => {
        const existing = recover(resolved.value, input.id);
        if (existing) {
          return { board: existing.board, event: existing.events.at(-1)!, created: false };
        }
        const tags = normalizeTags(input.tags);
        const payload = {
          id: input.id,
          task: input.task || "",
          constraints: input.constraints || [],
          ...(tags.length ? { tags } : {}),
          atlas: input.atlas || null,
        };
        const event = newEvent(null, "open", `open-${input.id}`, payload);
        const board = createBoard(payload, event);
        appendEvent(resolved.value, event);
        saveSnapshot(resolved.value, board);
        return { board, event, created: true };
      }),
    };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
}

export function readBoard(id: string): StoreResult<Blackboard | null> {
  const resolved = resolveBoardDir(id);
  if (!resolved.ok) return resolved;
  try {
    if (!existsSync(resolved.value)) return { ok: true, value: null };
    return { ok: true, value: withLock(resolved.value, () => recover(resolved.value, id)?.board || null) };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
}

/** Reads a board without a lock, repair, migration, or any other write. */
export function inspectBoard(id: string): StoreResult<Blackboard | null> {
  const resolved = resolveBoardDir(id);
  if (!resolved.ok) return resolved;
  try {
    return { ok: true, value: recover(resolved.value, id, true)?.board || null };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
}

/**
 * Computes a bounded streaming SHA-256 for server-side auto-pinning when the caller omitted file_sha256.
 * Plain-text files claimed verified without a quote or atlas_ptr are intentionally NOT auto-pinned so
 * unquoted text claims cannot upgrade to declared via hash-only matching.
 */
function hashLocalSourceForPin(corpusDir: string, provenance: Record<string, unknown>): string | undefined {
  if (provenance.file_sha256 !== undefined) return undefined;
  const sourceId = typeof provenance.source_id === "string" ? provenance.source_id : "";
  if (!sourceId.trim() || classifySource(sourceId) !== "local") return undefined;
  const configured = corpusDir.trim() || process.env.BLACKBOARD_CORPUS_DIR?.trim();
  if (!configured) return undefined;
  let root: string;
  try {
    root = realpathSync(configured);
    if (!statSync(root).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const file = resolveCorpusFile(root, sourceId);
  if ("problem" in file) return undefined;
  const measured = readCorpusFile(file, { text: false, hash: true });
  if (measured.problem || !measured.sha256) return undefined;
  const verification = String(provenance.verification_status || "unknown");
  const quote = typeof provenance.quote === "string" ? provenance.quote.trim() : "";
  const atlasPtr = typeof provenance.atlas_ptr === "string" ? provenance.atlas_ptr.trim() : "";
  const locator = typeof provenance.locator === "string" ? provenance.locator.trim() : "";
  if (verification === "verified" && !quote && !atlasPtr) {
    return measured.text_problem !== undefined && Boolean(locator) ? measured.sha256 : undefined;
  }
  return measured.sha256;
}

export function transactBoard(
  id: string,
  idempotencyKey: string,
  action: BlackboardEvent["action"],
  payload: Record<string, unknown>,
  validate?: (board: Blackboard) => void,
  options?: { autoPinSourceHash?: boolean },
): StoreResult<Transaction> {
  const resolved = resolveBoardDir(id);
  if (!resolved.ok) return resolved;
  try {
    if (!existsSync(resolved.value)) throw new StoreFailure("not_found", "Blackboard not found");
    if (!idempotencyKey) throw new StoreFailure("invalid_idempotency_key", "idempotency_key is required");
    const rawProv = options?.autoPinSourceHash && payload.provenance && typeof payload.provenance === "object"
      ? payload.provenance as Record<string, unknown>
      : null;
    const needsAutoPin = Boolean(
      rawProv && rawProv.file_sha256 === undefined && typeof rawProv.source_id === "string" && rawProv.source_id.trim(),
    );
    // Hash large local corpus files strictly OUTSIDE .lock so writers never time out.
    // If atlas.corpus_dir changes concurrently, release the lock and re-hash outside .lock (bounded retries).
    let preCorpusDir: string | null = null;
    let preHash: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (needsAutoPin && preCorpusDir === null) {
        try {
          const pre = recover(resolved.value, id, true);
          if (pre && !pre.events.some(event => event.idempotency_key === idempotencyKey)) {
            preCorpusDir = pre.board.atlas?.corpus_dir || "";
            preHash = hashLocalSourceForPin(preCorpusDir, rawProv!);
          }
        } catch { /* fall through to locked recover for authoritative error handling */ }
      }
      const outcome = withLock(resolved.value, (): { tx: Transaction } | { retryCorpusDir: string } => {
        const recovered = recover(resolved.value, id);
        if (!recovered) throw new StoreFailure("not_found", "Blackboard not found");
        // Hash strictly the caller's normalized payload BEFORE auto-pinning so retries after disk edits dedupe cleanly.
        const hash = requestHash(payload);
        const previous = recovered.events.find(event => event.idempotency_key === idempotencyKey);
        if (previous) {
          if (previous.request_hash !== hash || previous.action !== action) {
            throw new StoreFailure("idempotency_conflict", "Idempotency key was used for a different request");
          }
          return { tx: { board: recovered.board, event: previous, deduped: true } };
        }
        validate?.(recovered.board);
        let committedPayload = payload;
        if (needsAutoPin) {
          const currentCorpusDir = recovered.board.atlas?.corpus_dir || "";
          if (preCorpusDir !== currentCorpusDir && attempt < 2) {
            return { retryCorpusDir: currentCorpusDir };
          }
          if (preCorpusDir === currentCorpusDir && preHash) {
            committedPayload = { ...payload, provenance: { ...rawProv!, file_sha256: preHash } };
          }
        }
        const event = newEvent(recovered.board, action, idempotencyKey, committedPayload, hash);
        const board = applyEvent(recovered.board, event);
        appendEvent(resolved.value, event);
        saveSnapshot(resolved.value, board);
        return { tx: { board, event, deduped: false } };
      });
      if ("tx" in outcome) return { ok: true, value: outcome.tx };
      // Re-hash outside .lock against the updated corpus_dir on the next iteration.
      preCorpusDir = outcome.retryCorpusDir;
      preHash = hashLocalSourceForPin(preCorpusDir, rawProv!);
    }
    throw new StoreFailure("lock_timeout", "Timed out committing blackboard transaction");
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
}

function corpusRoot(board: Blackboard): string | null {
  const configured = board.atlas?.corpus_dir.trim() || process.env.BLACKBOARD_CORPUS_DIR?.trim();
  if (!configured) return null;
  try {
    const root = realpathSync(configured);
    return statSync(root).isDirectory() ? root : null;
  } catch {
    return null;
  }
}

const errorCode = (error: unknown): string =>
  error && typeof error === "object" && "code" in error ? String(error.code) : "";

function resolveCorpusFile(root: string, sourceId: string): CorpusFile | { problem: SourceProblem } {
  // Checked on every platform, so a board grounds the same way wherever it is read.
  if (/^([\\/]|[A-Za-z]:)/.test(sourceId) || sourceId.split(/[\\/]/).includes("..")) return { problem: "source_escape" };
  try {
    const path = realpathSync(resolve(root, sourceId));
    if (path !== root && !inside(root, path)) return { problem: "source_escape" };
    const info = statSync(path, { bigint: true });
    if (!info.isFile()) return { problem: "source_missing" };
    return {
      // Case aliases on case-insensitive filesystems share an inode, so they are read once.
      key: `${info.dev}:${info.ino}:${path.toLowerCase()}`,
      path,
      canonical_source: relative(root, path).split(sep).join("/"),
    };
  } catch (error) {
    // Only non-existence / invalid-path errors prove the source cannot exist; transient/access errors (e.g. ETIMEDOUT, EACCES, EIO) fail closed as unreadable.
    return {
      problem: ["ENOENT", "ENOTDIR", "EINVAL", "ENAMETOOLONG", "ERR_INVALID_ARG_VALUE"].includes(errorCode(error))
        ? "source_missing" : "source_unreadable",
    };
  }
}

/** Measures a file in one bounded pass, holding its contents in memory only when text is needed. */
function readCorpusFile(file: CorpusFile, want: { text: boolean; hash: boolean }): SourceMeasurement {
  try {
    const fd = openSync(file.path, "r");
    try {
      const before = fstatSync(fd);
      if (want.hash && before.size > MAX_HASH_BYTES) return { problem: "source_too_large" };
      let textProblem: SourceMeasurement["text_problem"] = before.size > MAX_SOURCE_BYTES ? "source_too_large"
        : BINARY_SOURCE.test(file.path) ? "binary_source_unparsed" : undefined;
      const hash = want.hash ? createHash("sha256") : null;
      const keepText = want.text && !textProblem;
      if (!hash && !keepText) return { text_problem: textProblem };
      const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
      const kept: Buffer[] = [];
      let total = 0;
      let sniffed = 0;
      for (let length; (length = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
        total += length;
        // Growth past the measured size also bounds the read by the limits above.
        if (total > before.size) return { problem: "source_unreadable" };
        const bytes = chunk.subarray(0, length);
        if (!textProblem && sniffed < BINARY_SNIFF_BYTES) {
          if (bytes.subarray(0, BINARY_SNIFF_BYTES - sniffed).includes(0)) textProblem = "binary_source_unparsed";
          sniffed += length;
        }
        hash?.update(bytes);
        if (keepText) kept.push(Buffer.from(bytes));
      }
      const after = fstatSync(fd);
      if (total !== before.size || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
        return { problem: "source_unreadable" };
      }
      const contents = Buffer.concat(kept);
      return {
        ...(hash ? { sha256: hash.digest("hex") } : {}),
        ...(keepText && !textProblem ? { text: contents.toString("utf8") } : { text_problem: textProblem }),
      };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { problem: ["ENOENT", "ENOTDIR"].includes(errorCode(error)) ? "source_missing" : "source_unreadable" };
  }
}

/** Measures the board against the corpus as it is now; nothing is written to the board. */
export function measureBoard(board: Blackboard): BoardMeasurement {
  const root = corpusRoot(board);
  const groundings = groundRecords(board.records, root === null ? null : {
    resolve: sourceId => resolveCorpusFile(root, sourceId),
    read: readCorpusFile,
  });
  return {
    groundings,
    summary: summarizeGrounding(board, groundings),
    staleness: measureStaleness(board, groundings),
  };
}

export function listAllBlackboards(tag?: string): Array<Record<string, unknown>> {
  const [wantedTag] = normalizeTags([tag]);
  const root = rootDir();
  if (!existsSync(root)) return [];
  const results: Array<Record<string, unknown>> = [];
  for (const name of readdirSync(root).sort()) {
    if (!ID_PATTERN.test(name) || RESERVED.test(name)) continue;
    const loaded = readBoard(name);
    if (!loaded.ok) {
      // An unreadable board's tags are unknown, so a filter must not hide the error.
      results.push({ blackboard_id: name, error: loaded.error });
    } else if (loaded.value) {
      const tags = loaded.value.tags || [];
      if (wantedTag && !tags.includes(wantedTag)) continue;
      const outstanding = outstandingWork(loaded.value);
      results.push({
        blackboard_id: name,
        task: loaded.value.task,
        tags,
        revision: loaded.value.revision,
        records: loaded.value.records.length,
        open_questions: outstanding.open_questions.length,
        handoffs: outstanding.handoffs.length,
        unresolved_challenges: outstanding.unresolved_challenges.length,
        reopened_decisions: outstanding.reopened_decisions.length,
        updated_at: loaded.value.updated_at,
      });
    }
  }
  // Newest first, then ID; unreadable boards have no timestamp and sort last.
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return results.sort((a, b) => compare(String(b.updated_at || ""), String(a.updated_at || ""))
    || compare(String(a.blackboard_id), String(b.blackboard_id)));
}

export function exportBoard<T>(
  id: string,
  publish: (board: Blackboard, exportDir: string) => T,
): StoreResult<T> {
  const resolved = resolveBoardDir(id);
  if (!resolved.ok) return resolved;
  try {
    if (!existsSync(resolved.value)) throw new StoreFailure("not_found", "Blackboard not found");
    return {
      ok: true,
      value: withLock(resolved.value, () => {
        const board = recover(resolved.value, id)?.board;
        if (!board) throw new StoreFailure("not_found", "Blackboard not found");
        const exportDir = resolveExportDir(id);
        if (!exportDir.ok) throw exportDir.error;
        return publish(board, exportDir.value);
      }),
    };
  } catch (error) {
    return { ok: false, error: publicError(error) };
  }
}
export function resolveExportDir(id: string): StoreResult<string> {
  const resolved = resolveBoardDir(id);
  if (!resolved.ok) return resolved;
  try {
    if (!existsSync(resolved.value)) throw new StoreFailure("not_found", "Blackboard not found");
    const exports = join(resolved.value, "exports");
    if (existsSync(exports) && lstatSync(exports).isSymbolicLink()) {
      throw new StoreFailure("path_escape", "Export directory may not be a link or junction");
    }
    mkdirSync(exports, { recursive: true });
    const realBoard = realpathSync(resolved.value);
    const realExports = realpathSync(exports);
    if (!inside(realBoard, realExports)) throw new StoreFailure("path_escape", "Export path escapes the board");
    return { ok: true, value: realExports };
  } catch (error) {
    return { ok: false, error: publicError(error, "path_error") };
  }
}
