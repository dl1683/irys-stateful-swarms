// Behaviour of bb_add_document_version and bb_stale_findings, over stdio.
import { spawn } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const dir = mkdtempSync(join(tmpdir(), "bb-versions-"));
let pass = 0, fail = 0;

function check(label, got, want = true) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}: ${label}${ok ? "" : `\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
}

function start(mode = "json") {
  const proc = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, CLAUDE_PROJECT_DIR: dir, BLACKBOARD_MCP_OUTPUT: mode } });
  const waiting = new Map();
  let id = 0;
  createInterface({ input: proc.stdout }).on("line", l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  proc.on("exit", () => { for (const done of waiting.values()) done({ error: "server exited" }); });
  const send = (method, params) => new Promise(done => {
    waiting.set(++id, done);
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const ready = send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0.1" } })
    .then(() => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"));
  return {
    async call(name, args) {
      await ready;
      const r = await send("tools/call", { name, arguments: args });
      const text = r.result?.content[0].text ?? JSON.stringify(r);
      return mode === "json" ? JSON.parse(text) : text;
    },
    stop: () => proc.kill(),
  };
}

const V1 = `# Fees
The Borrower pays the Agent an annual agency fee of $50,000.
# Notice
Either party may end this agreement by giving 30 days written notice to the other party.
# Records
The Borrower keeps proper books and records at its registered office at all times.
# Reports
The Agent delivers audited accounts to every Lender within 90 days of the year end.
`;
const V2 = V1.replace("$50,000", "$75,000").replace(/# Reports\n.*\n/, "");
const V3 = V2.replace("30 days written", "60 days written");

const by = (r, id) => r.checks.find(c => c.entry_id === id)?.verdict;
const obs = (content, evidence, extra = {}) => ({ type: "observation", label: content, content, confidence: 0.9, source: { document: "doc_1", evidence }, ...extra });

async function board(bb) {
  const { blackboard_id } = await bb.call("bb_create", { task: "Review the facility agreement" });
  const call = (tool, args = {}) => bb.call(tool, { blackboard_id, ...args });
  await call("bb_add_document", { name: "Agreement v1", text: V1 });
  await call("bb_mark_read", { doc_id: "doc_1" });
  const { created_entries } = await call("bb_add_entries", { entries: [
    obs("Agency fee is $50,000", "annual agency fee of $50,000"),
    obs("30 days notice", "giving 30 days written notice"),
    obs("Records at registered office", "keeps proper books and records at its registered office"),
    obs("Accounts within 90 days", "delivers audited accounts to every Lender within 90 days"),
  ] });
  const [fee, notice, records, reports] = created_entries.map(e => e.id);
  // Agents write conclusions last, so they point back at the evidence.
  const later = await call("bb_add_entries", { entries: [
    { type: "calculation", content: "Five years of agency fees cost $250,000", confidence: 0.9, supports_entries: [fee] },
    { type: "analysis", content: "Exit is quick", confidence: 0.9, supports_entries: [notice] },
  ] });
  const [cost, exit] = later.created_entries.map(e => e.id);
  const strategy = (await call("bb_add_entries", { entries: [{ type: "strategy", content: "Budget $250,000 for the Agent", confidence: 0.9, supports_entries: [cost] }] })).created_entries[0].id;
  return { id: blackboard_id, call, fee, notice, records, reports, cost, exit, strategy };
}

const contents = s => s.must_include_entries.map(e => e.content);

async function main() {
  console.log("=== Document versions ===\n");
  const server = start();

  console.log("A clause changes");
  const b = await board(server);
  check("converged before the new version", (await b.call("bb_convergence")).converged);
  const v2 = await b.call("bb_add_document_version", { version_of: "doc_1", name: "Agreement v2", text: V2 });
  check("changed amount", by(v2, b.fee), "changed");
  check("untouched clauses hold", [by(v2, b.notice), by(v2, b.records)], ["holds", "holds"]);
  check("removed clause needs review", by(v2, b.reports), "review");
  check("replacement quotes the new clause", v2.replacements.map(e => [e.source.document, e.content.includes("$75,000"), e.supersedes_entries]), [["doc_2", true, [b.fee]]]);
  check("conclusions are followed two steps down", v2.disputed_conclusions.map(e => e.id), [b.cost, b.strategy]);
  const s2 = contents(await b.call("bb_synthesis"));
  check("synthesis drops the old fee and what rested on it", s2.some(c => c.includes("$50,000") || c.includes("$250,000")), false);
  check("synthesis gives the new fee", s2.some(c => c.includes("$75,000")));
  check("synthesis keeps what still holds", s2.includes("30 days notice") && s2.includes("Exit is quick"));
  check("convergence is blocked", (await b.call("bb_convergence")).converged, false);

  console.log("\nStale findings, then settling them");
  const file = join(dir, ".blackboard", b.id, "state.json");
  const before = readFileSync(file, "utf8");
  const stale = await b.call("bb_stale_findings");
  check("lists the stale findings", stale.findings.map(f => [f.entry_id, f.status]), [[b.fee, "superseded"], [b.reports, "disputed"]]);
  check("shows both clauses", stale.findings[0].old_text.includes("$50,000") && stale.findings[0].new_text.includes("$75,000"));
  check("names what replaced it", stale.findings[0].replaced_by, v2.replacements[0].id);
  check("lists conclusions and their cause", stale.conclusions.map(c => [c.entry_id, c.rests_on]), [[b.cost, b.fee], [b.strategy, b.cost]]);
  check("counts what is left", stale.unresolved, 3);
  check("does not write to the board", readFileSync(file, "utf8") === before);
  const signals = (await b.call("bb_get_state")).signals.map(s => s.id);
  const fixes = await b.call("bb_add_entries", { entries: [
    { type: "calculation", content: "Five years of agency fees cost $375,000", confidence: 0.9, supports_entries: [v2.replacements[0].id], supersedes_entries: [b.cost], addresses_signals: signals },
    { type: "strategy", content: "Budget $375,000 for the Agent", confidence: 0.9, supersedes_entries: [b.strategy] },
    { type: "observation", content: "No duty to deliver audited accounts", confidence: 0.9, source: { document: "doc_2" }, supersedes_entries: [b.reports] },
  ] });
  await b.call("bb_mark_read", { doc_id: "doc_2" });
  const noQuote = fixes.created_entries[2].id;
  const settled = await b.call("bb_stale_findings");
  check("nothing left to settle", [settled.unresolved, settled.conclusions], [0, []]);
  check("converged again", (await b.call("bb_convergence")).converged);

  console.log("\nA third version, after a restart");
  server.stop();
  const again = start();
  const call = (tool, args = {}) => again.call(tool, { blackboard_id: b.id, ...args });
  check("the replaced version is refused", !!(await call("bb_add_document_version", { version_of: "doc_1", name: "v3", text: V3 })).error?.includes("doc_2"));
  const v3 = await call("bb_add_document_version", { version_of: "doc_2", name: "Agreement v3", text: V3 });
  check("a finding still citing v1 is checked against v3", by(v3, b.notice), "changed");
  check("the v2 replacement holds in v3", by(v3, v2.replacements[0].id), "holds");
  check("settled findings are not checked again", v3.checks.some(c => [b.fee, b.reports].includes(c.entry_id)), false);
  check("its conclusion is disputed", v3.disputed_conclusions.map(e => e.id), [b.exit]);
  check("doc_id narrows the report", (await call("bb_stale_findings", { doc_id: "doc_3" })).findings.map(f => f.entry_id).sort(), [noQuote, b.notice].sort());
  check("a finding with no quote cannot be confirmed", by(v3, noQuote), "review");

  console.log("\nOther cases");
  const c = await board(again);
  check("unknown document", (await c.call("bb_add_document_version", { version_of: "doc_9", name: "x", text: V2 })).error, "Document not found");
  check("empty text", !!(await c.call("bb_add_document_version", { version_of: "doc_1", name: "x", text: " \n" })).error);
  check("a refused call adds nothing", (await c.call("bb_get_state")).documents.length, 1);
  const extra = (await c.call("bb_add_entries", { entries: [
    obs("Paraphrased", "the fee looks high to us"),
    { type: "analysis", content: "Fee is above market", confidence: 0.9, source: { document: "doc_1", evidence: "annual agency fee of $50,000" } },
    { type: "analysis", content: "Rests on nothing here", confidence: 0.9 },
    obs("Fee, cited by name", "annual agency fee of $50,000", { source: { document: "Agreement v1", evidence: "annual agency fee of $50,000" } }),
  ] })).created_entries.map(e => e.id);
  const euro = await c.call("bb_add_document_version", { version_of: "doc_1", name: "Agreement in euros", text: V1.replace("$50,000", "€50,000") });
  check("same figure in another currency is a change", by(euro, c.fee), "changed");
  check("a quote that is not in the old text cannot be confirmed", by(euro, extra[0]), "review");
  const status = Object.fromEntries((await c.call("bb_get_state", { entry_status: "active,disputed,superseded" })).entries.map(e => [e.id, e.status]));
  check("an analysis is disputed, not replaced by a quote", status[extra[1]], "disputed");
  check("unrelated analysis is left alone", status[extra[2]], "active");
  check("sources given by document name are checked", by(euro, extra[3]), "changed");

  const d = await board(again);
  const same = await d.call("bb_add_document_version", { version_of: "doc_1", name: "Reprint", text: V1 });
  check("an identical reprint changes nothing", [same.checks.every(x => x.verdict === "holds"), same.replacements, same.disputed_conclusions], [true, [], []]);
  await d.call("bb_add_entries", { entries: [{ type: "observation", content: "Fee was waived", supersedes_entries: [d.fee] }] });
  check("also finds conclusions left behind by a manual supersede", (await d.call("bb_stale_findings")).conclusions.map(x => [x.entry_id, x.status]), [[d.cost, "active"], [d.strategy, "active"]]);

  // supports_entries as documented: the evidence names the conclusion it supports.
  const f = await again.call("bb_create", { task: "forward links" });
  const fcall = (tool, args = {}) => again.call(tool, { blackboard_id: f.blackboard_id, ...args });
  await fcall("bb_add_document", { name: "Agreement v1", text: V1 });
  const goal = (await fcall("bb_add_entries", { entries: [{ type: "analysis", content: "The Agent is cheap", confidence: 0.9 }] })).created_entries[0].id;
  await fcall("bb_add_entries", { entries: [obs("Fee", "annual agency fee of $50,000", { supports_entries: [goal] })] });
  check("evidence naming its conclusion works too", (await fcall("bb_add_document_version", { version_of: "doc_1", name: "v2", text: V2 })).disputed_conclusions.map(e => e.id), [goal]);
  again.stop();

  console.log("\nText output");
  const rich = start("rich");
  const id = d.id;
  const long = V1.replace("$50,000", "$50,000, payable in advance on the first business day of each calendar year to the account named by the Agent, or $60,000 if paid late");
  const text = await rich.call("bb_add_document_version", { blackboard_id: id, version_of: "doc_2", name: "v3", text: long.replace("30 days", "45 days") });
  check("clauses are not cut off", text.includes("giving 45 days written notice to the other party"));
  check("stale findings render", (await rich.call("bb_stale_findings", { blackboard_id: id })).includes("old: Either party may end this agreement by giving 30 days"));
  rich.stop();

  console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`);
}

main().catch(err => { console.error("Test error:", err); fail++; }).finally(() => {
  rmSync(dir, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
});
