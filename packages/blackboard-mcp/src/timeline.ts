import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { basename, isAbsolute, join, relative, sep } from "path";
import type { Blackboard } from "./types.js";
import { normalizeBlackboard } from "./normalize.js";
import { auditBlackboard } from "./audit.js";

export interface TimelineIterationFrame {
  iteration: number;
  label: string;
  snapshot_file: string;
  entries_total: number;
  entries_delta: number;
  active_entries: number;
  disputed_entries: number;
  gaps_open: number;
  gaps_delta: number;
  signals_total: number;
  signals_open: number;
  signals_addressed: number;
  signals_resolved_delta: number;
  audit_errors: number;
  audit_warnings: number;
  entry_counts: Record<string, number>;
}

export interface TimelineDataset {
  source_dir: string;
  snapshot_files_scanned: number;
  finalBlackboard: Blackboard;
  frames: TimelineIterationFrame[];
}

function snapshotPriority(filename: string): { rank: number; label: string } {
  const low = filename.toLowerCase();
  if (low.includes("_final")) return { rank: 5, label: "final" };
  if (low.includes("_supervisor_approved")) return { rank: 4, label: "supervisor_approved" };
  if (low.includes("_post_state_conversion")) return { rank: 3.8, label: "post_state_conversion" };
  if (low.includes("_post_obligations")) return { rank: 3.6, label: "post_obligations" };
  if (low.includes("_post_analysis")) return { rank: 3.4, label: "post_analysis" };
  if (/_post_\d+/.test(low)) return { rank: 3, label: "post" };
  if (low.includes("_seed")) return { rank: 2, label: "seed" };
  if (/_pre_\d+/.test(low)) return { rank: 1, label: "pre" };
  return { rank: 0, label: "snapshot" };
}

/**
 * Load a directory of `blackboard_iter_*.json` snapshots into a canonical final
 * `Blackboard` plus a compact per-iteration timeline array for zero-lag playback.
 */
export function loadTimelineDirectory(dirPath: string, fallbackId?: string): TimelineDataset {
  if (!existsSync(dirPath)) {
    throw new Error(`Iterations directory not found: ${dirPath}`);
  }
  const dirAbs = realpathSync(dirPath);
  if (!statSync(dirAbs).isDirectory()) {
    throw new Error(`Iterations path is not a directory: ${dirPath}`);
  }

  const allFiles = readdirSync(dirAbs)
    .filter(f => f.startsWith("blackboard_iter_") && f.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b));

  if (allFiles.length === 0) {
    throw new Error(`No blackboard_iter_*.json snapshots found in: ${dirPath}`);
  }

  for (const file of allFiles) {
    const fullPath = join(dirAbs, file);
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to read non-regular or symlinked snapshot file: ${file}`);
    }
    const realFile = realpathSync(fullPath);
    const rel = relative(dirAbs, realFile);
    if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
      throw new Error(`Snapshot file escapes iterations directory: ${file}`);
    }
  }

  // Pick the highest-priority snapshot for each numeric iteration
  const bestByIter = new Map<number, { file: string; rank: number; label: string }>();
  for (const file of allFiles) {
    const match = file.match(/blackboard_iter_(\d+)/);
    if (!match) continue;
    const iter = parseInt(match[1], 10);
    const { rank, label } = snapshotPriority(file);
    const prev = bestByIter.get(iter);
    if (!prev || rank > prev.rank) {
      bestByIter.set(iter, { file, rank, label });
    }
  }

  const sortedIters = [...bestByIter.keys()].sort((a, b) => a - b);
  const frames: TimelineIterationFrame[] = [];
  let finalBlackboard: Blackboard | null = null;
  let prevEntries = 0;
  let prevResolved = 0;
  let prevGaps = 0;
  const resolvedId = fallbackId || basename(dirPath === "swarm" ? dirPath : dirPath);

  for (const iter of sortedIters) {
    const picked = bestByIter.get(iter)!;
    const raw = JSON.parse(readFileSync(join(dirAbs, picked.file), "utf8"));
    const bb = normalizeBlackboard(raw, resolvedId);

    const entryCounts: Record<string, number> = {};
    let activeCount = 0;
    let disputedCount = 0;
    let gapsOpen = 0;
    for (const e of bb.entries) {
      entryCounts[e.type] = (entryCounts[e.type] || 0) + 1;
      if (e.status === "active") activeCount++;
      if (e.status === "disputed") disputedCount++;
      if (e.type === "gap" && e.status === "active") gapsOpen++;
    }

    let sigOpen = 0;
    let sigAddr = 0;
    for (const s of bb.signals) {
      if (s.status === "open") sigOpen++;
      if (s.status === "addressed") sigAddr++;
    }

    const iterAudit = auditBlackboard(bb, { maxPerCategory: 0 });

    frames.push({
      iteration: iter,
      label: picked.label,
      snapshot_file: picked.file,
      entries_total: bb.entries.length,
      entries_delta: frames.length === 0 ? bb.entries.length : bb.entries.length - prevEntries,
      active_entries: activeCount,
      disputed_entries: disputedCount,
      gaps_open: gapsOpen,
      gaps_delta: frames.length === 0 ? gapsOpen : gapsOpen - prevGaps,
      signals_total: bb.signals.length,
      signals_open: sigOpen,
      signals_addressed: sigAddr,
      signals_resolved_delta: frames.length === 0 ? sigAddr : sigAddr - prevResolved,
      audit_errors: iterAudit.summary.errors,
      audit_warnings: iterAudit.summary.warnings,
      entry_counts: entryCounts,
    });

    prevEntries = bb.entries.length;
    prevResolved = sigAddr;
    prevGaps = gapsOpen;
    finalBlackboard = bb;
  }

  if (!finalBlackboard) {
    throw new Error(`Failed to parse any snapshot in: ${dirPath}`);
  }

  return {
    source_dir: dirPath,
    snapshot_files_scanned: allFiles.length,
    finalBlackboard,
    frames,
  };
}
