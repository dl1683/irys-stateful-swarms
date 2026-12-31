// Opt-in check for party names spelled differently (or confusingly alike) across board records.
// It only reports: it never edits, merges or splits anything on the board.
import type { Blackboard } from "./types.js";

export type Relation = "same_party_likely" | "needs_proof" | "keep_separate" | "unrelated";

// The Indic Unicode blocks (U+0900-U+0D7F) share one layout, so one offset table covers them all.
const VOWELS: Record<number, string> = { 5: "a", 6: "aa", 7: "i", 8: "ii", 9: "u", 10: "uu", 11: "ri", 14: "e", 15: "e", 16: "ai", 18: "o", 19: "o", 20: "au" };
const CONSONANTS = "k kh g gh n ch chh j jh n t th d dh n t th d dh n n p ph b bh m y r r l l l v sh sh s h".split(" "); // 0x15..0x39
const MATRAS: Record<number, string> = { 0x3e: "aa", 0x3f: "i", 0x40: "ii", 0x41: "u", 0x42: "uu", 0x43: "ri", 0x46: "e", 0x47: "e", 0x48: "ai", 0x4a: "o", 0x4b: "o", 0x4c: "au" };
const SIGNS: Record<number, string> = { 1: "n", 2: "n", 3: "h", 0x70: "n" };

export function romanize(word: string): string {
  let out = "";
  let pending = false; // consonant still carrying its inherent "a"
  let indoAryan = false;
  for (const ch of word.normalize("NFD")) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x900 || cp > 0xd7f) {
      out += (pending ? "a" : "") + ch;
      pending = false;
      continue;
    }
    indoAryan = cp < 0xb00;
    const at = cp & 0x7f;
    if (at === 0x3c) continue; // nukta
    if (at === 0x4d) { pending = false; continue; } // virama
    if (MATRAS[at]) { out += MATRAS[at]; pending = false; continue; }
    if (pending) out += "a";
    pending = at >= 0x15 && at <= 0x39;
    out += pending ? CONSONANTS[at - 0x15] : VOWELS[at] ?? SIGNS[at] ?? "";
  }
  // North Indian scripts drop the final inherent vowel; southern scripts write a virama instead.
  return out + (pending && !(indoAryan && out.length > 2) ? "a" : "");
}

const HONORIFICS = /^(mr|mrs|ms|smt|shrimati|dr|श्रीमती)\.?$/i;

export function nameTokens(name: string): string[] {
  return name.split(/[\s.]+/u).filter(t => t && !HONORIFICS.test(t)).map(t => romanize(t).toLowerCase().replace(/[^a-z]/g, "")).filter(Boolean);
}

const strictKey = (t: string) => t.replace(/x/g, "ksh").replace(/ee|ii/g, "i").replace(/oo|uu/g, "u").replace(/aa/g, "a").replace(/w/g, "v").replace(/(.)\1+/g, "$1").replace(/y$/, "i");
const looseKey = (t: string) => strictKey(t).replace(/sh/g, "s").replace(/([tdbgkjp])h/g, "$1").replace(/ph|f/g, "p").replace(/z/g, "j");

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

export function compareNames(a: string, b: string): Relation {
  const x = nameTokens(a), y = nameTokens(b);
  if (!x.length || !y.length) return "unrelated";
  if (strictKey(x.join("")) === strictKey(y.join(""))) return "same_party_likely";
  if (x.length !== y.length) {
    const [short, long] = x.length < y.length ? [x, y] : [y, x];
    const keys = long.map(looseKey);
    return short.length > 0 && short.every(t => keys.includes(looseKey(t))) ? "needs_proof" : "unrelated";
  }
  const differing = x.map((t, i) => [t, y[i]]).filter(([p, q]) => strictKey(p) !== strictKey(q));
  if (differing.every(([p, q]) => looseKey(p) === looseKey(q))) return "needs_proof";
  if (differing.length > 1) return "unrelated";
  const [p, q] = differing[0];
  if (p.length === 1 || q.length === 1) {
    if (p[0] !== q[0]) return x.length > 1 ? "keep_separate" : "unrelated";
    return "needs_proof";
  }
  const close = distance(looseKey(p), looseKey(q)) <= (Math.min(p.length, q.length) > 3 ? 2 : 1);
  return close ? "keep_separate" : "unrelated";
}

const WORD = String.raw`(?:\p{Lu}[\p{L}]*\.?|[\u0900-\u0963\u0971-\u0d7f]+)`;
const LABELLED = new RegExp(String.raw`(?<![\p{L}\p{M}])(?:Shri|Smt\.?|Mr\.?|Mrs\.?|Ms\.?|Dr\.?|श्रीमती|श्री|(?:Name|Party|नाम)\s*:)[ \t]*(${WORD}(?:[ \t]+${WORD}){0,3})`, "gu");

export interface NameSeen { name: string; record_ids: string[] }

/** Names come from person:/party: anchors and target ids, and from honorific or "Name:" mentions. */
export function extractNames(board: Pick<Blackboard, "records">, extra: string[] = []): NameSeen[] {
  const seen = new Map<string, Set<string>>();
  const add = (raw: string, id?: string) => {
    const name = raw.normalize("NFC").replace(/\s+/g, " ").replace(/(\p{L}{2,})\.$/u, "$1").trim();
    if (!nameTokens(name).length) return;
    const ids = seen.get(name) ?? new Set<string>();
    if (id) ids.add(id);
    seen.set(name, ids);
  };
  for (const record of board.records) {
    if (record.status === "withdrawn") continue;
    for (const ref of [...record.anchors, ...record.target_ids]) {
      const tagged = /^(?:person|party):(.+)$/i.exec(ref);
      if (tagged) add(tagged[1].replace(/_/g, " "), record.id);
    }
    for (const match of record.content.matchAll(LABELLED)) add(match[1], record.id);
  }
  extra.forEach(name => add(name));
  return [...seen].map(([name, ids]) => ({ name, record_ids: [...ids] }));
}

export type Specialist = (a: string, b: string) => Promise<string>;

export async function resolveEntities(board: Pick<Blackboard, "records">, extra: string[] = [], specialist?: Specialist) {
  const names = extractNames(board, extra).slice(0, 200);
  const false_splits: object[] = [], needs_proof: object[] = [], false_merge_risks: object[] = [];
  let specialist_errors = 0;
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = names[i], b = names[j];
      let relation = compareNames(a.name, b.name);
      if (relation === "unrelated") continue;
      // A model may only make a "same" answer more cautious, never upgrade anything to "same".
      if (relation === "same_party_likely" && specialist) {
        try {
          if ((await specialist(a.name, b.name)).trim().toUpperCase() !== "SAME") relation = "needs_proof";
        } catch { specialist_errors++; }
      }
      const pair = { a: a.name, b: b.name, record_ids: [...new Set([...a.record_ids, ...b.record_ids])] };
      (relation === "same_party_likely" ? false_splits : relation === "needs_proof" ? needs_proof : false_merge_risks).push(pair);
    }
  }
  return { names, false_splits, needs_proof, false_merge_risks, specialist_errors };
}

/** Optional external model (any OpenAI-compatible server). No weights are bundled. */
export function httpSpecialist(url: string, timeoutMs = 25_000): Specialist {
  return async (a, b) => {
    const response = await fetch(`${url.replace(/\/$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ temperature: 0, max_tokens: 8, messages: [{ role: "user", content: `Do these two names refer to the same person? Answer SAME, DIFFERENT or NEEDS_PROOF.\nA: ${a}\nB: ${b}` }] }),
    });
    if (!response.ok) throw new Error(`specialist HTTP ${response.status}`);
    const body = await response.json() as { choices: { message: { content: string } }[] };
    return body.choices[0].message.content;
  };
}
