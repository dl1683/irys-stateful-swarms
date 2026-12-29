import type { Blackboard, Entry, Signal } from "./types.js";

const priorities = ["low", "medium", "high", "critical"] as const;

export function raisePriority(signal: Signal, requested?: Signal["priority"]): boolean {
  if (!requested || priorities.indexOf(requested) <= priorities.indexOf(signal.priority)) return false;
  signal.priority = requested;
  return true;
}

// Only explicit supersession invalidates an answer. A new note alone is not a correction.
export function reopen(signal: Signal, iteration: number): void {
  signal.status = "open";
  signal.addressed_by = null;
  signal.iteration_created = iteration;
}

// Older servers left links to superseded answers. Repair the in-memory view without
// writing on read. Only trust a replacement that explicitly addresses this question.
export function reconcileAnswers(bb: Blackboard): void {
  const byId = new Map(bb.entries.map(e => [e.id, e]));
  const replacements = new Map<string, Entry>();
  for (const entry of bb.entries) {
    for (const previous of entry.supersedes_entries ?? []) {
      replacements.set(previous, entry);
    }
  }
  for (const signal of bb.signals) {
    if (signal.status !== "addressed" || !signal.addressed_by) continue;
    let answer = byId.get(signal.addressed_by);
    if (answer && answer.status !== "superseded" && answer.status !== "retracted") continue;
    const visited = new Set<string>();
    while (answer?.status === "superseded" && !visited.has(answer.id)) {
      visited.add(answer.id);
      answer = replacements.get(answer.id);
    }
    if (answer?.status === "active" && answer.addresses_signals.includes(signal.id)) {
      signal.addressed_by = answer.id;
    } else {
      reopen(signal, bb.iteration);
    }
  }
}
