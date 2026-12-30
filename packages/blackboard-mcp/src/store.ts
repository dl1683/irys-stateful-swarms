import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync, rmSync } from "fs";
import { randomUUID } from "crypto";
import { join } from "path";
import type { Blackboard } from "./types.js";

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
export const STORE_ROOT = join(PROJECT_DIR, ".blackboard");
export const blackboards = new Map<string, Blackboard>();

let entryCounter = 0;
let signalCounter = 0;

export function genEntryId(): string {
  return `e${++entryCounter}`;
}

export function genSignalId(): string {
  return `s${++signalCounter}`;
}

export function stateDir(bbId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(bbId)) throw new Error("Invalid blackboard_id: use only letters, numbers, underscores and hyphens");
  const d = join(STORE_ROOT, bbId);
  mkdirSync(d, { recursive: true });
  return d;
}

export function saveState(bb: Blackboard): void {
  const d = stateDir(bb.id);
  bb.updated_at = new Date().toISOString();
  const tmp = join(d, `state.${process.pid}.tmp`); // per-process: concurrent servers must not share a temp file
  const target = join(d, "state.json");
  writeFileSync(tmp, JSON.stringify(bb, null, 2), "utf-8");
  renameSync(tmp, target);
}

export function loadState(bbId: string): Blackboard | null {
  // Always re-read disk: another agent's server process may have written since our last call.
  const f = join(stateDir(bbId), "state.json");
  if (!existsSync(f)) return null;
  const bb: Blackboard = JSON.parse(readFileSync(f, "utf-8"));
  blackboards.set(bbId, bb);
  for (const e of bb.entries) {
    const n = parseInt(e.id.slice(1));
    if (n > entryCounter) entryCounter = n;
  }
  for (const s of bb.signals) {
    const n = parseInt(s.id.slice(1));
    if (n > signalCounter) signalCounter = n;
  }
  return bb;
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

// ── Cross-process lock ────────────────────────────────────────────────
// Several agents (Claude Code, Codex, Gemini CLI, ...) each run their own server
// process against the same .blackboard/. Every tool call runs load → mutate → save
// under this lock so concurrent writers can't overwrite each other.
// ponytail: one lock per project; per-blackboard locks if contention ever matters.
const LOCK_TIMEOUT_MS = 30_000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
};

// Remove a lock whose holder process is gone. Reclaimers serialize on a mkdir mutex, and
// .lock can only disappear by unlink (nobody can create it while it exists), so the
// content we re-read under the mutex is exactly what we delete.
function reclaimIfDead(path: string): void {
  const mutex = `${path}.reclaim`;
  try { mkdirSync(mutex); } catch { return; } // someone else is reclaiming
  try {
    const holder = readFileSync(path, "utf-8");
    const pid = parseInt(holder);
    if (pid && !pidAlive(pid)) rmSync(path, { force: true });
  } catch { /* lock already gone */ } finally {
    rmSync(mutex, { recursive: true, force: true });
  }
}

async function acquireLock(): Promise<{ path: string; token: string }> {
  mkdirSync(STORE_ROOT, { recursive: true });
  const path = join(STORE_ROOT, ".lock");
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      writeFileSync(path, token, { flag: "wx" }); // atomic create-if-absent
      return { path, token };
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    }
    reclaimIfDead(path);
    // ponytail: a reclaimer that crashes inside its ~1ms window leaves .lock.reclaim; the timeout message covers it.
    if (Date.now() > deadline) throw new Error(`Blackboard is locked by another agent for over ${LOCK_TIMEOUT_MS / 1000}s. If no agent is running, delete ${path} (and ${path}.reclaim).`);
    await sleep(2 + Math.random() * 3); // async: the server keeps serving its event loop while it waits
  }
}

function releaseLock({ path, token }: { path: string; token: string }) {
  try { if (readFileSync(path, "utf-8") === token) rmSync(path, { force: true }); } catch { /* already gone */ }
}

// Same-process calls queue here so they never spin against our own lock.
let queue: Promise<unknown> = Promise.resolve();

export function withLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const lock = await acquireLock();
    try { return await fn(); } finally { releaseLock(lock); }
  });
  queue = run.catch(() => undefined);
  return run;
}
