// A legal memo that notices when the law under it changes.
//
// Usage (from packages/blackboard-mcp, after npm run build):
//   node examples/legal_memo_demo.mjs build  <project-dir>   writes the memo, issues an answer receipt
//   node examples/legal_memo_demo.mjs amend  <project-dir>   the gratuity rule for fixed-term staff changes
//   node examples/legal_memo_demo.mjs reset  <project-dir>   start again
// Each step writes <project-dir>/memo.html. Open it; after amend, switch between "As written" and "Now".
//
// The extracts are simplified for the demo. The change mirrors a real one: under India's Labour Codes
// (in force from 21 November 2025), fixed-term employees qualify for gratuity after one year instead of five.
import { spawn } from "child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";

const [step, dirArg] = process.argv.slice(2);
if (!["build", "amend", "reset"].includes(step) || !dirArg) {
  console.error("usage: node examples/legal_memo_demo.mjs build|amend|reset <project-dir>");
  process.exit(2);
}
const project = resolve(dirArg);
const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const STATE = join(project, "demo-state.json");
const OUT = join(project, "memo.html");

const GRATUITY_V1 = `Gratuity rules for fixed-term staff (simplified extract)

## Rule 1: Eligibility
A fixed-term employee becomes eligible for gratuity after continuous service of not less than five years.

## Rule 2: Amount
For every completed year of service, the employer shall pay gratuity at the rate of fifteen days' wages.
`;
const GRATUITY_V2 = GRATUITY_V1.replace("not less than five years", "not less than one year");

const HOURS = `Working hours (simplified extract)

## Rule 1: Weekly limit
No worker shall be required or allowed to work for more than forty-eight hours in any week.
`;

const CONTRACT = `Kesar Logistics: delivery staff fixed-term contract (template)

## Clause 2: Term
This contract is for a fixed term of two years.

## Clause 5: Wages
Monthly wages: Rs 18,000.

## Clause 7: Hours
Rostered hours: forty-six hours a week.

## Schedule
This template is used for 120 delivery staff.
`;

const SUPERVISORS = `Kesar Logistics: warehouse supervisors (HR note)

## Service
Warehouse supervisors have an average of seven years of continuous service.
`;

if (step === "reset") {
  rmSync(join(project, ".blackboard"), { recursive: true, force: true });
  rmSync(STATE, { force: true });
  rmSync(OUT, { force: true });
  console.log(`Reset ${project}`);
  process.exit(0);
}

mkdirSync(project, { recursive: true });
const proc = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, BLACKBOARD_MCP_OUTPUT: "json", CLAUDE_PROJECT_DIR: project } });
let buf = "", seq = 1;
const pend = new Map();
proc.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); pend.get(m.id)?.(m); } catch {} } });
const req = (method, params) => new Promise(r => { const n = seq++; pend.set(n, r); proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
const call = async (name, args) => {
  const res = await req("tools/call", { name, arguments: args });
  const text = res.result?.content?.[0]?.text ?? "";
  try { return JSON.parse(text); } catch { throw new Error(`${name}: ${text || JSON.stringify(res.error)}`); }
};
await req("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legal-memo-demo", version: "1" } });
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const MEMO = {
  to: "Head of People, Kesar Logistics",
  from: "Employment team",
  re: "Gratuity for delivery staff on two-year fixed-term contracts",
  note: "The extracts this memo relies on are simplified for this demonstration and are not legal advice. Kesar Logistics is a made-up company.",
};
const exportMemo = async bb => call("bb_export", { blackboard_id: bb, path: OUT, format: "memo", memo: MEMO });

if (step === "build") {
  if (existsSync(STATE)) { console.error("Already built. Run reset first."); proc.kill(); process.exit(1); }
  const { blackboard_id: bb } = await call("bb_create", { task: MEMO.re });
  const doc = async (name, text) => (await call("bb_add_document", { blackboard_id: bb, name, text })).doc_id;
  const gr = await doc("Gratuity rules", GRATUITY_V1);
  const hr = await doc("Working hours rules", HOURS);
  const ct = await doc("Delivery staff contract", CONTRACT);
  const sv = await doc("Supervisors HR note", SUPERVISORS);

  const facts = await call("bb_add_entries", { blackboard_id: bb, worker_id: "associate", entries: [
    { label: "Eligible after five years", content: "A fixed-term employee becomes eligible for gratuity only after five years of continuous service.", source: { document: gr, section: "Rule 1", evidence: "not less than five years" }, value: { name: "qualifying_years", is: 5 }, confidence: 0.95 },
    { label: "Fifteen days' wages a year", content: "Gratuity is fifteen days' wages for every completed year of service.", source: { document: gr, section: "Rule 2", evidence: "fifteen days' wages" }, value: { name: "days_per_year", is: 15 }, confidence: 0.95 },
    { label: "Two-year contracts", content: "Kesar's delivery staff are engaged on fixed-term contracts of two years.", source: { document: ct, section: "Clause 2", evidence: "fixed term of two years" }, value: { name: "contract_years", is: 2 }, confidence: 0.95 },
    { label: "Wages Rs 18,000 a month", content: "Their monthly wages are Rs 18,000.", source: { document: ct, section: "Clause 5", evidence: "Monthly wages: Rs 18,000" }, value: { name: "monthly_wage", is: 18000 }, confidence: 0.95 },
    { label: "120 delivery staff", content: "The contract is used for 120 delivery staff.", source: { document: ct, section: "Schedule", evidence: "120 delivery staff" }, value: { name: "headcount", is: 120 }, confidence: 0.9 },
    { label: "Weekly limit 48 hours", content: "No worker may work more than 48 hours in a week.", source: { document: hr, section: "Rule 1", evidence: "forty-eight hours in any week" }, value: { name: "weekly_limit", is: 48 }, confidence: 0.95 },
    { label: "Roster 46 hours", content: "The delivery roster is 46 hours a week.", source: { document: ct, section: "Clause 7", evidence: "forty-six hours a week" }, value: { name: "roster_hours", is: 46 }, confidence: 0.9 },
    { label: "Supervisors: seven years", content: "Warehouse supervisors have on average seven years of continuous service.", source: { document: sv, section: "Service", evidence: "seven years of continuous service" }, value: { name: "supervisor_years", is: 7 }, confidence: 0.85 },
  ] });
  const f = Object.fromEntries(facts.created_entries.map(e => [e.value.name, e.id]));

  const analysis = await call("bb_add_entries", { blackboard_id: bb, worker_id: "associate", entries: [
    { type: "analysis", label: "Delivery staff not eligible", content: "", rule: { name: "eligible", expr: "contract_years >= qualifying_years", says: {
      false: "Delivery staff leave at the end of a two-year contract, before the qualifying period, so they are not entitled to gratuity.",
      true: "Delivery staff who complete a two-year contract meet the qualifying period, so they are entitled to gratuity.",
    } }, confidence: 0.9 },
  ] });
  const eligible = analysis.created_entries[0].id;
  const money = await call("bb_add_entries", { blackboard_id: bb, worker_id: "associate", entries: [
    { type: "calculation", label: "Gratuity per worker", content: "", rule: { name: "per_worker", expr: "eligible ? round(monthly_wage / 26 * days_per_year * contract_years) : 0", says: "Gratuity owed to each worker who completes a contract: Rs {result}." }, confidence: 0.9 },
  ] });
  const perWorker = money.created_entries[0].id;
  const more = await call("bb_add_entries", { blackboard_id: bb, worker_id: "associate", entries: [
    { type: "calculation", label: "Total liability", content: "", rule: { name: "liability", expr: "per_worker * headcount", says: "Across all 120 delivery staff, that is Rs {result} for each contract cycle." }, confidence: 0.9 },
    { type: "analysis", label: "Roster within limit", content: "", rule: { expr: "roster_hours <= weekly_limit", says: { true: "The 46-hour roster is within the weekly limit.", false: "The 46-hour roster is over the weekly limit." } }, confidence: 0.9 },
    { type: "analysis", label: "Supervisors eligible", content: "", rule: { expr: "supervisor_years >= qualifying_years", says: { true: "Warehouse supervisors already meet the qualifying period and are entitled to gratuity.", false: "Warehouse supervisors do not yet meet the qualifying period." } }, confidence: 0.85 },
  ] });
  const [liability, roster, supers] = more.created_entries.map(e => e.id);

  const advice = await call("bb_add_entries", { blackboard_id: bb, worker_id: "associate", entries: [
    { type: "strategy", label: "No provision for FY 2027", content: "Kesar does not need to set aside a gratuity provision for delivery staff in the FY 2027 budget.", derived_from: [eligible, liability], confidence: 0.8 },
    { type: "strategy", label: "Keep two-year contracts", content: "Keep the contract length at two years. It stays well clear of the qualifying period.", derived_from: [eligible, f.qualifying_years], confidence: 0.75 },
    { type: "strategy", label: "Roster can stay", content: "No change to the delivery roster is needed.", derived_from: [roster], confidence: 0.8 },
    { type: "strategy", label: "Keep supervisor provision", content: "Keep the existing gratuity provision for warehouse supervisors.", derived_from: [supers], confidence: 0.8 },
  ] });
  const noProvision = advice.created_entries[0].id;

  const receipt = await call("bb_receipt", {
    blackboard_id: bb,
    question: "Do we need to budget for gratuity for delivery staff on two-year contracts?",
    answer: "No. They leave before the five-year qualifying period, so no gratuity provision is needed for FY 2027.",
    cites: [eligible, perWorker, noProvision],
  });
  writeFileSync(STATE, JSON.stringify({ bb, gratuity_doc: gr, receipt: receipt.receipt, receipt_file: receipt.file }, null, 2));
  await exportMemo(bb);
  console.log(`Memo written: ${OUT}`);
  console.log(`Answer receipt: ${receipt.file}`);
} else {
  if (!existsSync(STATE)) { console.error("Run build first."); proc.kill(); process.exit(1); }
  const st = JSON.parse(readFileSync(STATE, "utf-8"));
  const up = await call("bb_add_document", { blackboard_id: st.bb, name: "Gratuity rules", text: GRATUITY_V2 });
  const lw = up.live_witness;
  for (const r of lw.revised ?? []) {
    console.log(`Revised ${r.entry}: ${r.detail}`);
    for (const c of r.recomputed) console.log(`  re-worked ${c.entry}: ${c.from} -> ${c.to}`);
    if (r.still_hold.length) console.log(`  re-worked, same answer: ${r.still_hold.join(", ")}`);
    if (r.at_risk.length) console.log(`  needs review: ${r.at_risk.join(", ")}`);
  }
  const check = await call("bb_check_receipt", { blackboard_id: st.bb, receipt: st.receipt });
  console.log(`\nReceipt ${st.receipt}: ${check.summary}`);
  await exportMemo(st.bb);
  console.log(`\nMemo updated: ${OUT}`);
}
proc.kill();
