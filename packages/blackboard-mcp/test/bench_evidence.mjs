// Measures the evidence check on real prose: this repository's own long documents.
// Genuine quotes get harmless formatting noise; altered quotes get one realistic error.
// Seeded, so results are repeatable. Usage: npm run build && npm run bench:evidence
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { checkQuote } from "../dist/evidence.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const docs = ["whitepaper.md", "docs/LOOP_ARCHITECTURE.md", "docs/SWARM_INTELLIGENCE.md", "FAILURE_ANALYSIS.md"]
  .map(f => ({ id: f, name: f, text: readFileSync(join(root, f), "utf-8") }));

let seed = 20261226;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = a => a[Math.floor(rnd() * a.length)];

const sentences = docs.flatMap(d => d.text.split(/(?<=[.!?])\s+|\n+/)
  .map(s => s.trim()).filter(s => /^[A-Z]/.test(s) && !/[|`*#\[\]]/.test(s) && s.split(/\s+/).length >= 8 && s.split(/\s+/).length <= 45)
  .map(s => ({ doc: d, s })));

const SAMPLE = 300;
const shuffled = () => {
  const a = [...sentences];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

const swapWord = s => { // replace one ordinary word with another from the corpus
  const w = s.split(" "), idx = w.map((x, i) => i).filter(i => /^[a-z]{5,}$/.test(w[i]));
  if (!idx.length) return null;
  const i = pick(idx), r = pick(sentences).s.split(" ").filter(x => /^[a-z]{5,}$/.test(x) && x !== w[i]);
  if (!r.length) return null;
  w[i] = pick(r); return w.join(" ");
};
const NEG = /\b(is|are|was|were|does|do|can|should|must|will)\b(?! not)/;
const kinds = {
  "genuine: unchanged": s => s,
  "genuine: case, spacing, curly quotes": s => s.replace(/ /g, () => (rnd() < 0.2 ? "\n  " : " ")).replace(/'/g, "’").toUpperCase(),
  "genuine: fragment": s => { const w = s.split(" "); return w.slice(1, 7).join(" "); },
  "altered: number changed": s => /\d/.test(s) ? s.replace(/\d/, d => String((+d + 1 + Math.floor(rnd() * 8)) % 10)) : null,
  "altered: 'not' inserted": s => NEG.test(s) ? s.replace(NEG, "$1 not") : null,
  "altered: 'not' removed": s => / not /.test(s) ? s.replace(" not ", " ") : null,
  "altered: one word swapped": swapWord,
  "altered: quote from another document": null,
};

console.log(`${sentences.length} sentences from ${docs.length} documents\n`);
console.log("case".padEnd(40), "tested", "verified", "blocked", "warned");
for (const [name, fn] of Object.entries(kinds)) {
  const n = { verified: 0, blocked: 0, other: 0 }; let total = 0;
  // Altered quotes need a full fuzzy search each, so those run on a random sample.
  const pool = name.startsWith("genuine") ? sentences : shuffled();
  for (const { doc, s } of pool) {
    if (!name.startsWith("genuine") && total >= SAMPLE) break;
    const other = docs.filter(d => d !== doc && !d.text.includes(s));
    const q = fn ? fn(s) : s, target = fn ? doc : pick(other);
    if (!q || !target) continue;
    total++;
    const st = checkQuote(target, q).status;
    n[st === "verified" ? "verified" : ["altered", "too_short", "not_found"].includes(st) ? "blocked" : "other"]++;
  }
  console.log(name.padEnd(40), String(total).padStart(6), String(n.verified).padStart(8), String(n.blocked).padStart(7), String(n.other).padStart(6));
}
