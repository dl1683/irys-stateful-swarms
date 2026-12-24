#!/usr/bin/env node
/**
 * blackboard-receipt: check an answer receipt from a shell or CI.
 *
 *   blackboard-receipt .blackboard/<board>/receipts/<id>.json [--json]
 *
 * With the blackboard next to the receipt, it runs the full check: witnesses are re-run,
 * values are revised, rules recompute, and the answer is compared statement by statement.
 * Without it, it checks each witnessed file and web page directly.
 * --offline checks the files and pages directly even when the blackboard is there.
 * Exit code: 0 the answer holds, 1 it changed, 2 the receipt could not be read.
 */
import { readFileSync, existsSync } from "fs";
import { resolve, dirname, join, sep } from "path";

const args = process.argv.slice(2);
const json = args.includes("--json");
const offline = args.includes("--offline");
const file = args.find(a => !a.startsWith("--"));
if (!file) {
  console.error("usage: blackboard-receipt <receipt.json> [--json] [--offline]");
  process.exit(2);
}
const abs = resolve(file);
let receipt: any;
try { receipt = JSON.parse(readFileSync(abs, "utf-8")); } catch (e) {
  console.error(`could not read ${file}: ${(e as Error).message}`);
  process.exit(2);
}
if (receipt?.kind !== "blackboard-answer-receipt") {
  console.error(`${file} is not an answer receipt`);
  process.exit(2);
}

const marker = `${sep}.blackboard${sep}`;
const project = abs.includes(marker) ? abs.slice(0, abs.indexOf(marker)) : process.cwd();
const statePath = join(project, ".blackboard", receipt.blackboard_id, "state.json");
process.env.CLAUDE_PROJECT_DIR = project;

const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

if (!offline && existsSync(statePath)) {
  const { loadState, saveState } = await import("./store.js");
  const { verify } = await import("./witness.js");
  const { compareReceipt } = await import("./receipt.js");
  const bb = loadState(receipt.blackboard_id)!;
  await verify(bb, { scope: receipt.items.map((i: any) => i.entry), maxAgeSeconds: 0 });
  saveState(bb);
  const check = compareReceipt(bb, receipt);
  if (json) console.log(JSON.stringify(check, null, 2));
  else {
    console.log(`Receipt ${receipt.id}, issued ${when(receipt.issued_at)}`);
    console.log(`Q: ${receipt.question}\n`);
    console.log(check.summary);
    for (const c of check.changes) {
      console.log(`\n  ${c.entry} ${c.label}${c.role === "premise" ? " (the answer rests on this)" : ""}`);
      if (c.now && c.now !== c.was) { console.log(`    was  ${c.was}`); console.log(`    now  ${c.now}`); }
      else console.log(`    ${c.was}   [${c.status_was} → ${c.status_now}]`);
      console.log(`    why  ${c.why}`);
    }
  }
  process.exit(check.verdict === "holds" ? 0 : 1);
} else {
  const { checkReceiptOffline } = await import("./receipt.js");
  const lines = await checkReceiptOffline(receipt, project);
  const changed = lines.filter(l => l.state === "changed");
  if (json) console.log(JSON.stringify({ receipt: receipt.id, verdict: changed.length ? "changed" : "holds", lines }, null, 2));
  else {
    console.log(`Receipt ${receipt.id}, issued ${when(receipt.issued_at)} (checked without the blackboard)`);
    console.log(`Q: ${receipt.question}\n`);
    for (const l of lines) {
      console.log(`  ${l.state === "holds" ? "holds  " : l.state === "changed" ? "CHANGED" : l.state.padEnd(7)} ${l.entry} ${l.label}  (${l.target})`);
      for (const m of l.missing ?? []) console.log(`           no longer says: ${m}`);
    }
    console.log(changed.length ? `\nThis answer no longer holds: ${changed.length} source${changed.length === 1 ? "" : "s"} changed.` : "\nEvery source this answer rests on still says the same.");
  }
  process.exit(changed.length ? 1 : 0);
}
