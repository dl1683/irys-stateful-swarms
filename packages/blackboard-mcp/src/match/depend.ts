// Which entries on a blackboard rest on which others.

export interface Linked { id: string; type: string; supports_entries: string[] }

/** How far from the source text each type sits. */
const LEVEL: Record<string, number> = { observation: 0, calculation: 1, analysis: 2, gap: 2, strategy: 3 };
const level = (e: Linked) => LEVEL[e.type] ?? 2;

/**
 * Entries that rest on `id`, directly.
 *
 * supports_entries means "this entry supports that one", so the target depends on
 * the holder. But an agent records its conclusion last and can only point back at
 * existing ids, so a conclusion often lists what it was drawn from. When the holder
 * is the more derived of the two (a strategy naming a calculation), the link is read
 * the other way round. An observation rests on its document, never on another entry.
 */
export function dependentsOf<T extends Linked>(entries: T[], id: string): T[] {
  const target = entries.find((e) => e.id === id);
  if (!target) return [];
  return entries.filter((e) => {
    if (e.id === id || level(e) === 0) return false;
    const up = level(e) - level(target);
    return (up >= 0 && target.supports_entries.includes(e.id)) || (up > 0 && e.supports_entries.includes(id));
  });
}

/** Everything downstream of `ids`, mapped to the entry that led to it. */
export function downstream<T extends Linked>(entries: T[], ids: string[]): Map<string, string> {
  const via = new Map<string, string>();
  const queue = [...ids];
  while (queue.length) {
    const id = queue.shift()!;
    for (const d of dependentsOf(entries, id)) {
      if (via.has(d.id)) continue;
      via.set(d.id, id);
      queue.push(d.id);
    }
  }
  return via;
}
