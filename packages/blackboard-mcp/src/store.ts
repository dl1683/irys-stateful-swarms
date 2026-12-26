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
  writeFileSync(tmp, JSON.stringify(bb, null, 2), "utf-8");
  renameSync(tmp, target);
}

/** Always reads from disk: another session may have changed the board since the last call. */
export function loadState(bbId: string): Blackboard | null {
  if (!/^[\w-]+$/.test(bbId)) return null;
  const f = join(STORE_ROOT, bbId, "state.json");
  if (!existsSync(f)) return null;
  return JSON.parse(readFileSync(f, "utf-8"));
}

function tryCreate(path: string, token = ""): boolean {
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), token }), { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

function readLock(path: string): { pid?: number; host?: string; token?: string } {
  try { return JSON.parse(readFileSync(path, "utf-8")) ?? {}; } catch { return {}; }
}

function isRunning(pid: number): boolean {
  // Updates never yield while holding the lock, so one with our own ID is from an earlier process.
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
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
    if (isStale(guard)) rmSync(guard, { force: true });
    return;
  }
  try { if (isStale(lock)) rmSync(lock, { force: true }); }
  finally { rmSync(guard, { force: true }); }
}

/**
 * Runs `change` on the latest saved board and saves the result, one writer at a time
 * across all server processes. Returns null if the board does not exist.
 * `change` must be synchronous, so nothing can interleave while the lock is held.
 */
export async function updateState<T>(bbId: string, change: (bb: Blackboard) => T): Promise<T | null> {
  if (!loadState(bbId)) return null;
  const lock = join(STORE_ROOT, bbId, ".lock");
  const token = randomUUID();
  const isOurs = () => readLock(lock).token === token;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (!tryCreate(lock, token)) {
    clearStale(lock);
    if (Date.now() > deadline) {
      throw new Error(`Blackboard ${bbId} is being updated by another session. Nothing was saved; try again.`);
    }
    await new Promise(r => setTimeout(r, 5 + Math.random() * 20));
  }
  try {
    const bb = loadState(bbId);
    if (!bb) return null;
    const result = change(bb);
    if (!isOurs()) throw new Error(`Blackboard ${bbId} was taken over by another session. Nothing was saved; try again.`);
    saveState(bb);
    return result;
  } finally {
    if (isOurs()) rmSync(lock, { force: true });
  }
}

export function listAllBlackboards(): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  if (existsSync(STORE_ROOT)) {
    for (const name of readdirSync(STORE_ROOT)) {
      const f = join(STORE_ROOT, name, "state.json");
      if (existsSync(f)) {
        try {
          const data = JSON.parse(readFileSync(f, "utf-8"));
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
