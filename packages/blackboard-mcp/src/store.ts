import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync, rmSync, statSync } from "fs";
import { randomUUID } from "crypto";
import { hostname } from "os";
import { join, resolve, sep } from "path";
import type { Blackboard } from "./types.js";

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
export const STORE_ROOT = join(PROJECT_DIR, ".blackboard");

const LOCK_TIMEOUT_MS = 10_000;
/** Used when the lock's owner can't be looked up, for example on another machine. */
const LOCK_STALE_MS = 30_000;
/** Limit for an owner that looks alive: after a crash, its process ID may belong to another program. */
const LOCK_LIVE_MS = 10 * 60_000;
/** The last update waiting on each board in this process. */
const queues = new Map<string, Promise<void>>();

/** Windows refuses these briefly while another process, or a virus scanner, has the file open. */
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
const isBusy = (e: unknown): boolean => process.platform === "win32" && BUSY.has(errorCode(e));
const errorCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? "";

/** Retries for about two seconds. The wait blocks, so an update never yields while it holds the lock. */
function retryBusy<T>(run: () => T): T {
  for (let wait = 5, left = 2_000; ; left -= wait, wait = Math.min(wait * 2, 100)) {
    try { return run(); } catch (e) {
      if (!isBusy(e) || left <= 0) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/** Clean-up must not turn a saved update into a reported failure, so errors are ignored. */
function tryRemove(path: string): void {
  try { retryBusy(() => rmSync(path, { force: true })); } catch { /* a leftover lock expires */ }
}

/** IDs come from the board itself, so they stay unique when several servers write to it. */
function nextId(prefix: string, items: Array<{ id: string }>): string {
  let max = 0;
  for (const { id } of items) {
    const n = parseInt(id.slice(1), 10);
    if (n > max) max = n;
  }
  return `${prefix}${max + 1}`;
}

export const genEntryId = (bb: Blackboard): string => nextId("e", bb.entries);
export const genSignalId = (bb: Blackboard): string => nextId("s", bb.signals);

export function stateDir(bbId: string): string {
  if (!bbId || bbId.includes("/") || bbId.includes("\\") || bbId === "." || bbId === "..") {
    throw new Error(`Invalid blackboard_id: ${bbId}`);
  }
  const root = resolve(STORE_ROOT);
  const d = resolve(root, bbId);
  if (!d.startsWith(root + sep)) {
    throw new Error(`Invalid blackboard_id: ${bbId}`);
  }
  mkdirSync(d, { recursive: true });
  return d;
}

export function saveState(bb: Blackboard): void {
  const d = stateDir(bb.id);
  bb.updated_at = new Date().toISOString();
  const tmp = join(d, `state.${randomUUID()}.tmp`);
  const target = join(d, "state.json");
  try {
    writeFileSync(tmp, JSON.stringify(bb, null, 2), "utf-8");
    retryBusy(() => renameSync(tmp, target));
  } catch (e) {
    tryRemove(tmp);
    throw e;
  }
}

const isValidId = (bbId: string): boolean => /^[\w-]+$/.test(bbId);

/** Always reads from disk: another session may have changed the board since the last call. */
export function loadState(bbId: string): Blackboard | null {
  if (!isValidId(bbId)) return null;
  try {
    return JSON.parse(retryBusy(() => readFileSync(join(STORE_ROOT, bbId, "state.json"), "utf-8")));
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    throw e;
  }
}

function tryCreate(path: string, token = ""): boolean {
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), token }), { flag: "wx" });
    return true;
  } catch (e) {
    // On Windows, a lock that is just being removed is "busy" rather than "exists".
    if (errorCode(e) === "EEXIST" || isBusy(e)) return false;
    throw e;
  }
}

function readLock(path: string): { pid?: number; host?: string; token?: string } {
  try { return JSON.parse(retryBusy(() => readFileSync(path, "utf-8"))) ?? {}; } catch { return {}; }
}

function isRunning(pid: number): boolean {
  // Updates never yield while holding the lock, so one with our own ID is from an earlier process.
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return errorCode(e) === "EPERM"; }
}

function isStale(path: string): boolean {
  let age: number;
  try { age = Date.now() - statSync(path).mtimeMs; } catch { return false; }
  const { pid, host } = readLock(path);
  if (!pid || host !== hostname()) return age > LOCK_STALE_MS;
  return !isRunning(pid) || age > LOCK_LIVE_MS;
}

/** Removes a lock left by a crash. A second lock stops two waiters both "removing" it. */
function clearStale(lock: string): void {
  if (!isStale(lock)) return;
  const guard = `${lock}.clear`;
  if (!tryCreate(guard)) {
    if (isStale(guard)) tryRemove(guard);
    return;
  }
  try { if (isStale(lock)) tryRemove(lock); }
  finally { tryRemove(guard); }
}

/** One attempt at an update, start to finish without yielding. Returns null if another session holds the lock. */
function tryUpdate<T>(bbId: string, change: (bb: Blackboard) => T): { value: T | null } | null {
  const lock = join(STORE_ROOT, bbId, ".lock");
  const token = randomUUID();
  const isOurs = () => readLock(lock).token === token;
  try {
    if (!tryCreate(lock, token)) return null;
  } catch (e) {
    if (errorCode(e) === "ENOENT") return { value: null }; // no such board
    throw e;
  }
  try {
    const bb = loadState(bbId);
    if (!bb) return { value: null };
    const value = change(bb);
    if (!isOurs()) throw new Error(`Blackboard ${bbId} was taken over by another session. Nothing was saved; try again.`);
    saveState(bb);
    return { value };
  } finally {
    if (isOurs()) tryRemove(lock);
  }
}

async function waitToUpdate<T>(bbId: string, change: (bb: Blackboard) => T): Promise<T | null> {
  const lock = join(STORE_ROOT, bbId, ".lock");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const done = tryUpdate(bbId, change);
    if (done) return done.value;
    clearStale(lock);
    if (Date.now() > deadline) {
      throw new Error(`Blackboard ${bbId} is being updated by another session. Nothing was saved; try again.`);
    }
    await new Promise(r => setTimeout(r, 5 + Math.random() * 20));
  }
}

/**
 * Runs `change` on the latest saved board and saves the result, one writer at a time
 * across all server processes. Returns null if the board does not exist.
 * `change` must be synchronous, so nothing can interleave while the lock is held.
 */
export async function updateState<T>(bbId: string, change: (bb: Blackboard) => T): Promise<T | null> {
  if (!isValidId(bbId)) return null;
  // Normally done at once, so a read that arrives right after this call sees the change.
  const done = queues.has(bbId) ? null : tryUpdate(bbId, change);
  if (done) return done.value;
  // Otherwise this process's updates take turns, so only one of them competes for the lock.
  const update = (queues.get(bbId) ?? Promise.resolve()).then(() => waitToUpdate(bbId, change));
  const settled = update.then(() => {}, () => {});
  queues.set(bbId, settled);
  try { return await update; }
  finally { if (queues.get(bbId) === settled) queues.delete(bbId); }
}

export function listAllBlackboards(): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  if (existsSync(STORE_ROOT)) {
    for (const name of readdirSync(STORE_ROOT)) {
      const f = join(STORE_ROOT, name, "state.json");
      if (existsSync(f)) {
        try {
          const data = JSON.parse(retryBusy(() => readFileSync(f, "utf-8")));
          const entries = data.entries || [];
          const signals = data.signals || [];
          const docs = data.documents || [];
          const typeCounts: Record<string, number> = {};
          for (const e of entries) {
            if (e.status === "active") typeCounts[e.type] = (typeCounts[e.type] || 0) + 1;
          }
          results.push({
            blackboard_id: name,
            task: (data.task || "").slice(0, 200),
            entries: entries.length,
            open_signals: signals.filter((s: Record<string, string>) => s.status === "open").length,
            documents: docs.map((d: Record<string, string>) => d.name).slice(0, 10),
            entry_types: typeCounts,
            iteration: data.iteration || 0,
            updated_at: data.updated_at || "",
          });
        } catch { /* skip corrupt */ }
      }
    }
  }
  return results;
}
