// Live Witness tests: facts that check themselves.
// Runs the real MCP server over stdio against a throwaway project directory.
import { spawn, spawnSync } from "child_process";
import { createServer } from "http";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, copyFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(__dirname, "..", "dist", "index.js");

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond) { console.log(`  PASS: ${label}`); pass++; }
  else { console.log(`  FAIL: ${label}${extra !== undefined ? "  → " + JSON.stringify(extra).slice(0, 400) : ""}`); fail++; }
}

class Client {
  constructor(projectDir) {
    this.proc = spawn("node", [SERVER_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, BLACKBOARD_MCP_OUTPUT: "json", CLAUDE_PROJECT_DIR: projectDir },
    });
    this.nextId = 1;
    this.pending = new Map();
    let buf = "";
    this.proc.stdout.on("data", d => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); p(msg); }
      }
    });
    this.proc.stderr.on("data", () => {});
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), 15000);
      this.pending.set(id, msg => { clearTimeout(t); resolve(msg); });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init() {
    await this.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0.1" } });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }
  async call(name, args) {
    const r = await this.request("tools/call", { name, arguments: args });
    const text = r?.result?.content?.[0]?.text;
    try { return JSON.parse(text); } catch { return { _raw: text, _error: r?.error }; }
  }
  close() { this.proc.kill(); }
}

const byId = (state, id) => state.entries.find(e => e.id === id);

async function main() {
  console.log("=== Live Witness Tests ===\n");
  const project = mkdtempSync(join(tmpdir(), "live-witness-"));
  const c = new Client(project);
  await c.init();

  // ── 1. Source witness + inferred lineage + document re-registration ──
  console.log("1. A statute is amended: source witness breaks, conclusions ripple, no links written");
  const { blackboard_id: bb } = await c.call("bb_create", { task: "Is our delivery-staff contract compliant with the labour code?" });
  const v1 = "## Section 12\nOvertime shall be paid at twice the ordinary rate of wages.\n\n## Section 19\nA worker may be engaged for at most 48 hours in a week.\n";
  const d1 = await c.call("bb_add_document", { blackboard_id: bb, name: "labour_code.txt", text: v1 });
  check("document registered", d1.doc_id === "doc_1", d1);

  const add1 = await c.call("bb_add_entries", {
    blackboard_id: bb,
    entries: [
      { type: "observation", label: "Overtime at twice wages", content: "Section 12 requires overtime at twice the ordinary rate.", source: { document: "doc_1", section: "Section 12", evidence: "Overtime shall be paid at twice the ordinary rate of wages" }, confidence: 0.9 },
      { type: "observation", label: "48-hour weekly cap", content: "Section 19 caps work at 48 hours a week.", source: { document: "doc_1", section: "Section 19", evidence: "at most 48 hours in a week" }, confidence: 0.9 },
    ],
  });
  const [obsOT, obsHours] = add1.created_entries.map(e => e.id);
  check("quoted evidence gets a source witness automatically", add1.created_entries.every(e => e.witness?.kind === "source" && e.witness.state === "holds"), add1.created_entries);

  // The agent writes conclusions with NO supports/derived_from links (as agents usually do).
  const add2 = await c.call("bb_add_entries", {
    blackboard_id: bb,
    entries: [
      { type: "analysis", label: "Contract overtime compliant", content: "The contract pays overtime at twice the rate, which meets Section 12.", confidence: 0.85 },
      { type: "analysis", label: "Shift pattern compliant", content: "Shifts total 46 hours a week, under the 48 hours cap.", confidence: 0.8 },
    ],
  });
  const [anlOT, anlHours] = add2.created_entries.map(e => e.id);
  check("lineage inferred from shared section anchor", (add2.created_entries[0].inferred_from || []).includes(obsOT), add2.created_entries[0]);
  check("lineage inferred from shared quantity anchor", (add2.created_entries[1].inferred_from || []).includes(obsHours), add2.created_entries[1]);
  check("unrelated observation not inferred", !(add2.created_entries[1].inferred_from || []).includes(obsOT), add2.created_entries[1]);

  const same = await c.call("bb_add_document", { blackboard_id: bb, name: "labour_code.txt", text: v1 });
  check("re-registering identical text is a no-op", same.unchanged === true && same.doc_id === "doc_1", same);

  const v2 = v1.replace("at most 48 hours in a week", "at most 44 hours in a week");
  const d2 = await c.call("bb_add_document", { blackboard_id: bb, name: "labour_code.txt", text: v2 });
  check("amended text updates the same document in place", d2.doc_id === "doc_1" && d2.new_version === 2, d2);
  check("only the witness on the changed section breaks", d2.live_witness?.broken?.length === 1 && d2.live_witness.broken[0].entry === obsHours, d2.live_witness);
  check("blast radius reaches the conclusion through the inferred link", d2.live_witness?.broken?.[0]?.at_risk?.includes(anlHours), d2.live_witness);

  let st = await c.call("bb_get_state", { blackboard_id: bb });
  check("changed fact is stale", byId(st, obsHours)?.status === "stale", byId(st, obsHours));
  check("conclusion resting on it is at_risk, marked probable", byId(st, anlHours)?.status === "at_risk" && byId(st, anlHours)?.risk?.probable === true, byId(st, anlHours));
  check("untouched fact and conclusion stay active", byId(st, obsOT)?.status === "active" && byId(st, anlOT)?.status === "active");
  const sig = st.signals.find(s => s.type === "reverification" && s.origin_entry === obsHours);
  check("critical reverification signal opened", sig?.priority === "critical", st.signals);

  let syn = await c.call("bb_synthesis", { blackboard_id: bb });
  const cited = syn.must_include_entries.map(e => e.id);
  check("synthesis does not cite the stale fact or at-risk conclusion", !cited.includes(obsHours) && !cited.includes(anlHours), cited);
  check("synthesis lists them under changed_since_recorded", syn.changed_since_recorded.stale_entries.length === 1 && syn.changed_since_recorded.at_risk_entries.length === 1, syn.changed_since_recorded);
  const conv = await c.call("bb_convergence", { blackboard_id: bb });
  check("convergence is blocked", conv.converged === false && conv.blockers.some(b => b.includes("stale")), conv.blockers);

  // The agent records the new value, superseding the stale fact, then re-checks the conclusion.
  const add3 = await c.call("bb_add_entries", {
    blackboard_id: bb,
    entries: [{ type: "observation", label: "44-hour weekly cap", content: "Amended Section 19 caps work at 44 hours a week.", source: { document: "doc_1", section: "Section 19", evidence: "at most 44 hours in a week" }, supersedes_entries: [obsHours], confidence: 0.9 }],
  });
  check("new value gets its own witness", add3.created_entries[0].witness?.state === "holds", add3.created_entries[0]);
  st = await c.call("bb_get_state", { blackboard_id: bb, entry_status: "active,disputed,at_risk,stale,superseded" });
  check("stale fact is now superseded", byId(st, obsHours)?.status === "superseded");
  check("conclusion stays at_risk until re-checked", byId(st, anlHours)?.status === "at_risk");
  const re = await c.call("bb_reaffirm", { blackboard_id: bb, entry_ids: [anlHours], verdict: "retract" });
  check("retracting the conclusion closes the signal", re.retracted.includes(anlHours) && re.closed_signals.includes(sig.id), re);
  check("retracting a conclusion nothing rests on opens no new signal", re.rippled.every(r => !r.signal) && re.closed_signals.length === 1, re);
  const conv2 = await c.call("bb_convergence", { blackboard_id: bb });
  check("convergence no longer blocked by Live Witness", !conv2.blockers.some(b => b.includes("stale") || b.includes("at_risk")), conv2.blockers);

  // ── 2. Silent drift in a project file ──
  console.log("\n2. Silent drift: a config file changes and nobody tells the blackboard");
  writeFileSync(join(project, "config.yaml"), "retry:\n  max_attempts: 3\n  backoff_ms: 200\n");
  const { blackboard_id: bb2 } = await c.call("bb_create", { task: "Why do payment calls time out?" });
  const f1 = await c.call("bb_add_entries", {
    blackboard_id: bb2,
    entries: [
      { type: "observation", label: "Retries capped at 3", content: "config.yaml sets max_attempts: 3 for payment retries.", witness: { kind: "file", target: "config.yaml", expect: "max_attempts: 3" }, confidence: 0.9 },
      { type: "observation", label: "Backoff 200ms", content: "Backoff is 200 ms between attempts.", witness: { kind: "file", target: "config.yaml", expect: "backoff_ms: 200" }, confidence: 0.9 },
    ],
  });
  const [obsRetry, obsBackoff] = f1.created_entries.map(e => e.id);
  check("file witnesses attached", f1.created_entries.every(e => e.witness?.kind === "file" && e.witness.state === "holds"), f1);
  const bad = await c.call("bb_add_entries", { blackboard_id: bb2, entries: [{ content: "Timeout is 10s.", witness: { kind: "file", target: "config.yaml", expect: "timeout: 10s" } }] });
  check("a witness that does not hold now is rejected", bad.live_witness.witness_errors.length === 1, bad.live_witness);
  const outside = await c.call("bb_add_entries", { blackboard_id: bb2, entries: [{ content: "Hosts file.", witness: { kind: "file", target: "../../../../etc/hosts" } }] });
  check("files outside the project are refused", outside.live_witness.witness_errors[0]?.error.includes("outside the project"), outside.live_witness);

  const f2 = await c.call("bb_add_entries", {
    blackboard_id: bb2,
    entries: [{ type: "calculation", label: "Worst-case retry time", content: `Worst case is 3 attempts × 200 ms = 600 ms before giving up (from ${obsRetry} and ${obsBackoff}).`, confidence: 0.85 }],
  });
  const calc = f2.created_entries[0].id;
  check("lineage inferred from entry IDs in the text", ["inferred_from"].every(k => (f2.created_entries[0][k] || []).includes(obsRetry) && f2.created_entries[0][k].includes(obsBackoff)), f2.created_entries[0]);

  const imp = await c.call("bb_impact", { blackboard_id: bb2, entry_id: obsRetry });
  check("bb_impact shows the blast radius without changing anything", imp.blast_radius.some(b => b.id === calc) && imp.cited_conclusions_affected.includes(calc), imp);

  // Someone edits the file. No tool call, no announcement.
  writeFileSync(join(project, "config.yaml"), "retry:\n  max_attempts: 5\n  backoff_ms: 200\n");
  syn = await c.call("bb_synthesis", { blackboard_id: bb2, max_age_seconds: 0 });
  check("synthesis catches the silent change before answering", syn.verification.broken.some(b => b.entry === obsRetry), syn.verification);
  check("the calculation built on it is withheld", !syn.must_include_entries.some(e => e.id === calc) && syn.changed_since_recorded.at_risk_entries.some(e => e.id === calc), syn);
  check("the unchanged fact is still cited", syn.must_include_entries.some(e => e.id === obsBackoff));

  // The file is reverted: the fact holds again and heals itself.
  writeFileSync(join(project, "config.yaml"), "retry:\n  max_attempts: 3\n  backoff_ms: 200\n");
  const heal = await c.call("bb_verify", { blackboard_id: bb2, scope: "all" });
  check("reverted file restores the fact", heal.restored.some(r => r.entry === obsRetry && r.released.includes(calc)), heal);
  check("and closes its reverification signal", heal.closed_signals.length === 1, heal);

  // Plain reads check too: an agent that only calls bb_get_state or bb_search still sees the change.
  writeFileSync(join(project, "config.yaml"), "retry:\n  max_attempts: 5\n  backoff_ms: 200\n");
  st = await c.call("bb_get_state", { blackboard_id: bb2 });
  check("bb_get_state re-checks what it returns", byId(st, obsRetry)?.status === "stale" && byId(st, calc)?.status === "at_risk" && st.verification?.broken?.length === 1, st.verification);
  writeFileSync(join(project, "config.yaml"), "retry:\n  max_attempts: 3\n  backoff_ms: 200\n");
  const found = await c.call("bb_search", { blackboard_id: bb2, query: "max_attempts" });
  check("bb_search re-checks matches: the fact heals", found.entry_results.some(e => e.entry_id === obsRetry && e.status === "active") && found.verification?.restored?.length === 1, found.verification);

  // A weak expect does not hide a change: the witness also pins the lines that carry what the entry states.
  writeFileSync(join(project, "flags.json"), '{\n  "new_checkout": { "enabled": true, "rollout_percent": 100 },\n  "dark_mode": { "enabled": false, "rollout_percent": 0 },\n  "saved_cards": { "enabled": true, "rollout_percent": 50 }\n}\n');
  const fl = await c.call("bb_add_entries", { blackboard_id: bb2, entries: [{ label: "Live features", content: "new_checkout is live at 100%; saved_cards at 50%; dark_mode is off.", witness: { kind: "file", target: "flags.json", expect: '"dark_mode": { "enabled": false' }, confidence: 0.9 }] });
  const flId = fl.created_entries[0].id;
  check("witness pins the lines for each value the entry states", fl.created_entries[0].witness?.pins === 3, fl.created_entries[0].witness);
  writeFileSync(join(project, "flags.json"), '{\n  "new_checkout": { "enabled": false, "rollout_percent": 0 },\n  "dark_mode": { "enabled": false, "rollout_percent": 0 },\n  "saved_cards": { "enabled": true, "rollout_percent": 50 }\n}\n');
  const flv = await c.call("bb_verify", { blackboard_id: bb2, scope: [flId] });
  check("a change the expect text does not cover still breaks the witness", flv.broken.some(b => b.entry === flId && b.detail.includes("new_checkout")), flv);

  // ── 3. Verify only what the answer rests on ──
  console.log("\n3. Cost: only witnesses on the answer's path are checked");
  const { blackboard_id: bb3 } = await c.call("bb_create", { task: "Footprint test" });
  const docText = Array.from({ length: 40 }, (_, i) => `Fact number ${i} says the value is ${1000 + i} units.`).join("\n");
  await c.call("bb_add_document", { blackboard_id: bb3, name: "facts.txt", text: docText });
  const many = await c.call("bb_add_entries", {
    blackboard_id: bb3,
    entries: Array.from({ length: 40 }, (_, i) => ({ content: `Value ${i}`, source: { document: "doc_1", evidence: `Fact number ${i} says the value is ${1000 + i} units` }, confidence: i < 3 ? 0.9 : 0.4 })),
  });
  check("40 witnessed facts", many.created_entries.filter(e => e.witness).length === 40);
  const fp = await c.call("bb_verify", { blackboard_id: bb3 });
  check("answer scope checks 3 of 40 witnesses", fp.witnesses_on_board === 40 && fp.in_scope === 3 && fp.checked === 3, fp);
  const cache = await c.call("bb_verify", { blackboard_id: bb3, max_age_seconds: 600 });
  check("local witnesses are always re-checked, never served from cache", cache.checked === 3 && cache.cached === 0, cache);

  // ── 4. URL witnesses ──
  console.log("\n4. URL witnesses: changed, gone, and unreachable pages");
  let page = "<html><body><h1>Rates</h1><p>GST on restaurant services is 5%.</p><script>x='18%'</script></body></html>";
  let status = 200;
  const http = createServer((req, res) => { res.writeHead(status, { "content-type": "text/html" }); res.end(page); });
  await new Promise(r => http.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${http.address().port}/rates`;
  const { blackboard_id: bb4 } = await c.call("bb_create", { task: "URL test" });
  const scriptOnly = await c.call("bb_add_entries", { blackboard_id: bb4, entries: [{ content: "18%", witness: { kind: "url", target: url, expect: "18%" } }] });
  check("text inside <script> does not count", scriptOnly.live_witness.witness_errors.length === 1, scriptOnly.live_witness);
  const u1 = await c.call("bb_add_entries", { blackboard_id: bb4, entries: [{ label: "GST 5%", content: "GST on restaurant services is 5%.", witness: { kind: "url", target: url, expect: "restaurant services is 5%" }, confidence: 0.9 }] });
  const obsGst = u1.created_entries[0].id;
  check("url witness attached", u1.created_entries[0].witness?.state === "holds", u1);
  status = 503;
  let uv = await c.call("bb_verify", { blackboard_id: bb4 });
  check("server error is unreachable, not a change", uv.unreachable.length === 1 && uv.broken.length === 0, uv);
  st = await c.call("bb_get_state", { blackboard_id: bb4 });
  check("fact stays active while unreachable", byId(st, obsGst)?.status === "active");
  status = 200; page = page.replace("is 5%", "is 18%");
  uv = await c.call("bb_verify", { blackboard_id: bb4 });
  check("changed page breaks the witness", uv.broken.some(b => b.entry === obsGst), uv);
  page = "<html><body><table><tr><td>Office furniture</td><td>GST 12%</td></tr><tr><td>Books</td><td>GST 0%</td></tr></table></body></html>";
  const row = await c.call("bb_add_entries", { blackboard_id: bb4, entries: [{ content: "Order 1043: ₹10,000 office furniture at 12% GST = ₹11,200.", witness: { kind: "url", target: url, expect: "Office furniture" }, confidence: 0.9 }] });
  check("a table row is one pinned line", row.created_entries[0].witness?.pins === 1, row.created_entries[0].witness);
  page = page.replace("GST 12%", "GST 5%");
  uv = await c.call("bb_verify", { blackboard_id: bb4, scope: [row.created_entries[0].id] });
  check("the rate changing in that row breaks it, though the expect text is still there", uv.broken.some(b => b.entry === row.created_entries[0].id), uv);
  page = "<html><body><h1>Rates</h1><p>GST on restaurant services is 18%.</p></body></html>";
  const ucache = await c.call("bb_add_entries", { blackboard_id: bb4, entries: [{ content: "GST on restaurant services is 18%.", witness: { kind: "url", target: url, expect: "restaurant services is 18%" }, confidence: 0.9 }] });
  uv = await c.call("bb_verify", { blackboard_id: bb4, scope: [ucache.created_entries[0].id], max_age_seconds: 600 });
  check("a freshly checked page is served from cache", uv.cached === 1 && uv.checked === 0, uv);
  status = 404;
  const { blackboard_id: bb5 } = await c.call("bb_create", { task: "404 test" });
  status = 200; page = "<p>Circular 12/2026 is in force.</p>";
  const u2 = await c.call("bb_add_entries", { blackboard_id: bb5, entries: [{ content: "Circular 12/2026 is in force.", witness: { kind: "url", target: url, expect: "Circular 12/2026" }, confidence: 0.9 }] });
  status = 404;
  uv = await c.call("bb_verify", { blackboard_id: bb5 });
  check("a page that is gone breaks the witness", uv.broken.length === 1 && uv.broken[0].entry === u2.created_entries[0].id, uv);
  http.close();

  // ── 5. Building on something already stale ──
  console.log("\n5. New conclusions built on stale facts start at risk");
  const late = await c.call("bb_add_entries", { blackboard_id: bb4, entries: [{ type: "analysis", content: "Menu prices must include GST.", derived_from: [obsGst], confidence: 0.8 }] });
  check("starts at_risk", late.created_entries[0].status === "at_risk" && late.created_entries[0].risk.lost.includes(obsGst), late.created_entries[0]);
  const keep = await c.call("bb_reaffirm", { blackboard_id: bb4, entry_ids: [obsGst], verdict: "holds" });
  check("reaffirming a stale fact drops its broken witness and releases dependents", keep.restored.includes(obsGst) && keep.released.includes(late.created_entries[0].id), keep);

  // ── 6. Supersede now ripples ──
  console.log("\n6. Superseding a fact puts what was built on it at risk");
  const { blackboard_id: bb6 } = await c.call("bb_create", { task: "Supersede test" });
  const s1 = await c.call("bb_add_entries", { blackboard_id: bb6, entries: [{ label: "Launch on 3 March", content: "Launch is planned for 3 March.", confidence: 0.9 }] });
  const s2 = await c.call("bb_add_entries", { blackboard_id: bb6, entries: [{ type: "analysis", content: "Marketing must start two weeks before launch.", supports_entries: [], derived_from: [s1.created_entries[0].id], confidence: 0.8 }] });
  const s3 = await c.call("bb_add_entries", { blackboard_id: bb6, entries: [{ label: "Launch moved", content: "Launch moved to 10 March.", supersedes_entries: [s1.created_entries[0].id], confidence: 0.9 }] });
  check("supersede ripples to the dependent", s3.live_witness.ripples[0]?.at_risk.includes(s2.created_entries[0].id), s3.live_witness);
  st = await c.call("bb_get_state", { blackboard_id: bb6 });
  check("the superseding entry itself is not put at risk", byId(st, s3.created_entries[0].id)?.status === "active");
  const ok = await c.call("bb_reaffirm", { blackboard_id: bb6, entry_ids: [s2.created_entries[0].id], verdict: "holds" });
  check("reaffirm holds restores it", ok.restored.length === 1 && ok.closed_signals.length === 1, ok);

  // ── 7. Persistence ──
  console.log("\n7. Witness state survives a restart");
  c.close();
  const c2 = new Client(project);
  await c2.init();
  st = await c2.call("bb_get_state", { blackboard_id: bb2 });
  check("witness reloaded from disk", byId(st, obsRetry)?.witness?.kind === "file" && byId(st, obsRetry).witness.checks >= 2, byId(st, obsRetry));
  writeFileSync(join(project, "config.yaml"), "retry:\n  max_attempts: 7\n");
  uv = await c2.call("bb_verify", { blackboard_id: bb2 });
  check("drift caught in a new session", uv.broken.some(b => b.entry === obsRetry) && uv.broken.some(b => b.entry === obsBackoff), uv);
  c2.close();

  // ── v1.2: names, versions, paraphrases, named files ──
  console.log("\n8. Pins cover names, versions and paraphrased lines; entries watch the files they name");
  const { mkdirSync } = await import("fs");
  mkdirSync(join(project, "ops"), { recursive: true });
  mkdirSync(join(project, "api"), { recursive: true });
  mkdirSync(join(project, "web"), { recursive: true });
  writeFileSync(join(project, "ops/oncall.json"), '{\n  "primary": "Priya Raman",\n  "secondary": "Dev Kapoor",\n  "escalation_minutes": 15\n}\n');
  writeFileSync(join(project, "api/package.json"), '{\n  "name": "ledger-api",\n  "engines": { "node": ">=18" }\n}\n');
  writeFileSync(join(project, "api/DEPLOY.md"), "Staging and production run Node 18 LTS.\n");
  writeFileSync(join(project, "web/package.json"), '{\n  "name": "web",\n  "engines": { "node": ">=20" }\n}\n');
  writeFileSync(join(project, "policy.md"), "# Devices\nContractors may use personal laptops for client work.\nEmployees get a company laptop.\n");
  const c3 = new Client(project);
  await c3.init();
  const { blackboard_id: bb8 } = await c3.call("bb_create", { task: "v1.2" });
  const v12 = await c3.call("bb_add_entries", { blackboard_id: bb8, entries: [
    { content: "Payments on-call primary is Priya Raman; escalate to the secondary after 15 minutes.", witness: { kind: "file", target: "ops/oncall.json", expect: "\"escalation_minutes\": 15" }, confidence: 0.9 },
    { content: "ledger-api package.json requires Node >=18; our hosts run Node 18 LTS, so they meet it.", witness: { kind: "file", target: "api/DEPLOY.md", expect: "Node 18 LTS" }, confidence: 0.9 },
    { content: "Contractors may use personal laptops for client work.", witness: { kind: "file", target: "policy.md", expect: "personal laptops" }, confidence: 0.9 },
    { content: "Escalation is in ops/oncall.json: the secondary is Dev Kapoor.", confidence: 0.9 },
    { content: "Every app's package.json sets an engines field.", confidence: 0.6 },
  ] });
  const [eName, eNode, eProse, eAuto, eAmbig] = v12.created_entries;
  check("a person's name pins its line", eName.witness?.pins >= 1, eName.witness);
  check("a version constraint in a named file is watched, though the witness points elsewhere", (eNode.witness?.also_watching ?? []).includes("api/package.json"), eNode.witness);
  check("a paraphrased line is pinned", eProse.witness?.pins >= 1, eProse.witness);
  check("an entry with no witness gets one on the file it names", eAuto.witness?.kind === "file" && eAuto.witness.target === "ops/oncall.json", eAuto);
  check("a file name that matches several files with no stated value is not watched", !eAmbig.witness, eAmbig);
  let v8 = await c3.call("bb_verify", { blackboard_id: bb8, scope: "all" });
  check("no false alarms before anything changes", v8.broken.length === 0, v8);
  writeFileSync(join(project, "ops/oncall.json"), '{\n  "primary": "Arjun Mehta",\n  "secondary": "Dev Kapoor",\n  "escalation_minutes": 15\n}\n');
  writeFileSync(join(project, "api/package.json"), '{\n  "name": "ledger-api",\n  "engines": { "node": ">=20" }\n}\n');
  writeFileSync(join(project, "policy.md"), "# Devices\nContractors must not use personal laptops for client work.\nEmployees get a company laptop.\n");
  v8 = await c3.call("bb_verify", { blackboard_id: bb8, scope: "all" });
  const brokenIds = v8.broken.map(b => b.entry);
  check("a changed name breaks the witness, though its expect still matches", brokenIds.includes(eName.id), v8);
  check("a changed version in the named file breaks the witness", brokenIds.includes(eNode.id) && v8.broken.find(b => b.entry === eNode.id).detail.includes("api/package.json"), v8);
  check("a changed modal verb breaks the paraphrase pin", brokenIds.includes(eProse.id), v8);
  check("an unrelated line changing leaves the auto witness alone", !brokenIds.includes(eAuto.id), v8);
  c3.close();

  // ── v1.3: a witness has to hold the values, not a note that points to them ──
  console.log("\n9. A note that only points to the values cannot be their witness");
  let rooms = "<html><body><table><tr><th>Room</th><th>Seats</th></tr><tr><td>Atlas</td><td>8</td></tr><tr><td>Borealis</td><td>12</td></tr></table></body></html>";
  const http9 = createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(rooms); });
  await new Promise(r => http9.listen(0, "127.0.0.1", r));
  const roomsUrl = `http://127.0.0.1:${http9.address().port}/rooms.html`;
  mkdirSync(join(project, "office"), { recursive: true });
  writeFileSync(join(project, "office/notes.txt"), `Meeting room details are published on the intranet page ${roomsUrl}\n`);
  writeFileSync(join(project, "office/sdk-notes.md"), "# Quill integration\nWe depend on the Quill SDK. Check the downloads page (sdk.html) for the current stable version.\n");
  writeFileSync(join(project, "office/prices.txt"), "desk_rental: 1200\n");
  const c4 = new Client(project);
  await c4.init();
  const { blackboard_id: bb9 } = await c4.call("bb_create", { task: "v1.3" });
  const ptr = await c4.call("bb_add_entries", { blackboard_id: bb9, entries: [
    { label: "Borealis seats 12", content: "Per rooms.html, Borealis seats 12 and Atlas seats 8.", witness: { kind: "file", target: "office/notes.txt", expect: "Meeting room details" }, confidence: 0.9 },
  ] });
  const ptrErr = ptr.live_witness.witness_errors[0]?.error ?? "";
  check("a witness on a pointer note is refused", ptr.live_witness.witness_errors.length === 1 && !ptr.created_entries[0].witness, ptr.live_witness);
  check("the refusal says where the values are published", ptrErr.includes(roomsUrl), ptrErr);
  const good = await c4.call("bb_witness", { blackboard_id: bb9, witnesses: [{ entry_id: ptr.created_entries[0].id, kind: "url", target: roomsUrl }] });
  check("the same fact witnessed on the page attaches", good.attached?.[0]?.witness?.state === "holds", good);
  const more = await c4.call("bb_add_entries", { blackboard_id: bb9, entries: [
    { content: "Current stable Quill SDK is v2.8.1, per office/sdk-notes.md and the downloads page.", confidence: 0.9 },
    { content: "Room bookings go through the intranet; office/notes.txt says where the details are.", witness: { kind: "file", target: "office/notes.txt", expect: "intranet page" }, confidence: 0.8 },
    { content: "Desk rental costs $1,200 a month.", witness: { kind: "file", target: "office/prices.txt", expect: "desk_rental" }, confidence: 0.9 },
  ] });
  const [eSdk, eProse9, eMoney] = more.created_entries;
  check("a named pointer file is not auto-watched for a version it does not hold", !eSdk.witness, eSdk);
  check("a fact that states no values can still witness a note", eProse9.witness?.state === "holds", more.live_witness);
  check("$1,200 matches 1200: number formatting is not a refusal", eMoney.witness?.state === "holds", more.live_witness);
  rooms = rooms.replace("<td>12</td>", "<td>16</td>");
  const v9 = await c4.call("bb_verify", { blackboard_id: bb9, scope: "all" });
  check("the page changing breaks the fact", v9.broken.some(b => b.entry === ptr.created_entries[0].id), v9);
  check("and nothing else", v9.broken.length === 1, v9);
  const exp = await c4.call("bb_export", { blackboard_id: bb9, path: join(project, "blast.html") });
  const { readFileSync } = await import("fs");
  const html = readFileSync(exp.path, "utf-8");
  check("the HTML export carries the blast-radius view", html.includes('id="blastBtn"') && html.includes('id="blastCard"') && html.includes("frameBlast"), exp);
  c4.close();
  http9.close();

  // ── v1.4: values that follow their source, conclusions that recompute ──
  console.log("\n10. A value moves at its source: the fact is revised, rules re-run, and only what changed is at risk");
  mkdirSync(join(project, "shop"), { recursive: true });
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 50\nzone_west_rate: 6.50\n");
  const c5 = new Client(project);
  await c5.init();
  const { blackboard_id: bb10 } = await c5.call("bb_create", { task: "v1.4 reactive" });
  const r1 = await c5.call("bb_add_entries", { blackboard_id: bb10, entries: [
    { label: "Free shipping from $50", content: "shop/checkout.yaml sets free shipping from $50.", value: { name: "free_shipping_min", is: 50 }, witness: { kind: "file", target: "shop/checkout.yaml", expect: "free_shipping_min: 50" }, confidence: 0.95 },
    { label: "West zone rate $6.50", content: "shop/checkout.yaml sets the west zone rate at $6.50.", value: { name: "west_rate", is: 6.5 }, witness: { kind: "file", target: "shop/checkout.yaml", expect: "zone_west_rate: 6.50" }, confidence: 0.9 },
  ] });
  const [eMin, eRate] = r1.created_entries.map(e => e.id);
  check("values are tracked at their source line", r1.created_entries.every(e => e.value?.tracked), r1.created_entries.map(e => e.value));
  const r2 = await c5.call("bb_add_entries", { blackboard_id: bb10, entries: [
    { type: "calculation", label: "$45 cart pays shipping", content: "", rule: { expr: "cart_total >= free_shipping_min", given: { cart_total: 45 }, says: { true: "A $45 cart ships free.", false: "A $45 cart pays shipping." } }, confidence: 0.9 },
    { type: "calculation", label: "$45 cart total", content: "A $45 cart costs $51.50 with shipping.", rule: { expr: "cart_total + (cart_total >= free_shipping_min ? 0 : west_rate)", given: { cart_total: 45 }, says: "A $45 cart costs ${result} with shipping.", name: "cart45_total" }, confidence: 0.9 },
    { type: "calculation", label: "$120 cart ships free", content: "", rule: { expr: "cart_total >= free_shipping_min", given: { cart_total: 120 }, says: { true: "A $120 cart ships free.", false: "A $120 cart pays shipping." } }, confidence: 0.9 },
  ] });
  const [eCalc, eTotal, eBig] = r2.created_entries;
  check("a rule runs when added, and its text comes from says", eCalc.rule?.is === false && eCalc.content === "A $45 cart pays shipping.", eCalc);
  check("a rule's inputs become its stated lineage", eCalc.derived_from?.includes(eMin) && eTotal.derived_from?.includes(eRate), [eCalc.derived_from, eTotal.derived_from]);
  check("a template rule states its number", eTotal.rule?.is === 51.5, eTotal.rule);
  const r3 = await c5.call("bb_add_entries", { blackboard_id: bb10, entries: [
    { type: "strategy", label: "Support script", content: `Tell customers with a $45 cart that shipping is extra, per ${eCalc.id}.`, derived_from: [eCalc.id], confidence: 0.8 },
    { type: "strategy", label: "Banner copy", content: `Banner: free shipping on orders over $50 (${eMin}).`, derived_from: [eMin], confidence: 0.8 },
    { type: "strategy", label: "Big-cart email", content: `Email big-cart customers that their order ships free, per ${eBig.id}.`, derived_from: [eBig.id], confidence: 0.8 },
  ] });
  const [eScript, eBanner, eEmail] = r3.created_entries.map(e => e.id);
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 40\nzone_west_rate: 6.50\n");
  let v10 = await c5.call("bb_verify", { blackboard_id: bb10, scope: "all" });
  const rev = v10.revised?.[0];
  check("the fact is revised in place, not marked stale", rev?.entry === eMin && rev.from === 50 && rev.to === 40 && v10.broken.length === 0, v10);
  st = await c5.call("bb_get_state", { blackboard_id: bb10 });
  check("its text now states the new value", byId(st, eMin).content.includes("$40") && byId(st, eMin).label === "Free shipping from $40" && byId(st, eMin).status === "active", byId(st, eMin));
  check("the revision keeps what it said before", byId(st, eMin).revised?.was?.includes("$50"), byId(st, eMin).revised);
  check("the $45 conclusion recomputes and flips", rev.recomputed.some(c => c.entry === eCalc.id && c.from === false && c.to === true) && byId(st, eCalc.id).content === "A $45 cart ships free.", [rev, byId(st, eCalc.id)]);
  check("a chained total recomputes", byId(st, eTotal.id).content === "A $45 cart costs $45 with shipping.", byId(st, eTotal.id));
  check("a rule whose answer did not change still holds", rev.still_hold.includes(eBig.id) && byId(st, eBig.id).status === "active", rev);
  check("what rests on an unchanged rule is not disturbed", byId(st, eEmail).status === "active", byId(st, eEmail));
  check("prose resting on a changed conclusion is at risk", byId(st, eScript).status === "at_risk", byId(st, eScript));
  check("prose stating the old value is at risk", byId(st, eBanner).status === "at_risk", byId(st, eBanner));
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping: disabled\nzone_west_rate: 6.50\n");
  v10 = await c5.call("bb_verify", { blackboard_id: bb10, scope: "all" });
  check("when the line itself is gone, the fact goes stale as before", v10.broken.some(b => b.entry === eMin), v10);

  console.log("\n11. A statute is amended: the cap is read again from the same sentence");
  const { blackboard_id: bb11 } = await c5.call("bb_create", { task: "statute" });
  const law1 = "## Section 19\nA worker may be engaged for at most 48 hours in a week.\n\n## Section 21\nOvertime shall be paid at twice the ordinary rate of wages.\n";
  await c5.call("bb_add_document", { blackboard_id: bb11, name: "labour_code.txt", text: law1 });
  const st1 = await c5.call("bb_add_entries", { blackboard_id: bb11, entries: [
    { label: "Weekly cap 48 hours", content: "Section 19 caps work at 48 hours a week.", source: { document: "doc_1", section: "Section 19", evidence: "at most 48 hours in a week" }, value: { name: "weekly_cap", is: 48 }, confidence: 0.95 },
  ] });
  const eCap = st1.created_entries[0].id;
  const st2 = await c5.call("bb_add_entries", { blackboard_id: bb11, entries: [
    { type: "analysis", label: "46-hour roster compliant", content: "", rule: { expr: "roster_hours <= weekly_cap", given: { roster_hours: 46 }, says: { true: "The 46-hour delivery roster is within the Section 19 cap.", false: "The 46-hour delivery roster breaches the Section 19 cap." } }, confidence: 0.9 },
  ] });
  check("a source witness tracks the value in its sentence", st1.created_entries[0].value?.tracked === true, st1.created_entries[0]);
  const reReg = await c5.call("bb_add_document", { blackboard_id: bb11, name: "labour_code.txt", text: law1.replace("48 hours", "44 hours") });
  st = await c5.call("bb_get_state", { blackboard_id: bb11 });
  check("the amendment revises the cap", byId(st, eCap).content === "Section 19 caps work at 44 hours a week." && byId(st, eCap).status === "active", [reReg.live_witness, byId(st, eCap)]);
  check("the compliance conclusion flips to a breach", byId(st, st2.created_entries[0].id).content.includes("breaches"), byId(st, st2.created_entries[0].id));
  const badRule = await c5.call("bb_add_entries", { blackboard_id: bb11, entries: [{ content: "x", rule: { expr: "hours <= nonexistent_cap" } }] });
  check("a rule naming an unknown value is reported, not stored", (badRule.live_witness.value_errors ?? []).length === 1 && !badRule.created_entries[0].rule, badRule.live_witness);

  console.log("\n12. Answer receipts: issue one, change a source, check it later");
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 50\nzone_west_rate: 6.50\n");
  const { blackboard_id: bb12 } = await c5.call("bb_create", { task: "receipts" });
  const q1 = await c5.call("bb_add_entries", { blackboard_id: bb12, entries: [
    { label: "Free shipping from $50", content: "Free shipping starts at $50.", value: { name: "free_min", is: 50 }, witness: { kind: "file", target: "shop/checkout.yaml", expect: "free_shipping_min: 50" }, confidence: 0.95 },
  ] });
  const q2 = await c5.call("bb_add_entries", { blackboard_id: bb12, entries: [
    { type: "calculation", label: "$45 cart pays shipping", content: "", rule: { expr: "cart >= free_min", given: { cart: 45 }, says: { true: "A $45 cart ships free.", false: "A $45 cart pays shipping." } }, confidence: 0.9 },
  ] });
  const cartId = q2.created_entries[0].id;
  const rc = await c5.call("bb_receipt", { blackboard_id: bb12, question: "Does a $45 cart ship free?", answer: "No. A $45 cart pays shipping; free shipping starts at $50.", cites: [cartId] });
  check("a receipt covers the cited conclusion and the fact under it", rc.items === 2 && rc.witnessed === 1 && rc.receipt.startsWith("rcpt-"), rc);
  let ck = await c5.call("bb_check_receipt", { blackboard_id: bb12, receipt: rc.receipt });
  check("checked straight away, it holds", ck.verdict === "holds" && ck.changes.length === 0, ck);
  const cli = (f, extra = []) => spawnSync(process.execPath, [join(__dirname, "..", "dist", "receipt_cli.js"), f, ...extra], { encoding: "utf-8" });
  let out = cli(rc.file);
  check("the shell checker agrees, exit code 0", out.status === 0 && /still holds/.test(out.stdout), out);
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 40\nzone_west_rate: 6.50\n");
  // Copy the receipt away from the board first, to check it later without the blackboard.
  const loose = join(mkdtempSync(join(tmpdir(), "rcpt-")), "receipt.json");
  copyFileSync(rc.file, loose);
  ck = await c5.call("bb_check_receipt", { blackboard_id: bb12, receipt: rc.receipt });
  const cc = ck.changes.find(c => c.entry === cartId);
  check("after the change, the receipt says the answer no longer holds", ck.verdict === "changed" && /no longer holds/.test(ck.summary), ck);
  check("it shows the cited statement was and now", cc?.was === "A $45 cart pays shipping." && cc?.now === "A $45 cart ships free." && cc?.role === "cited", cc);
  check("and says why, in words", ck.changes.length === 2 && ck.changes.every(c => /free_min changed from 50 to 40/.test(c.why)) && /because free_min changed from 50 to 40/.test(ck.summary), ck);
  out = cli(rc.file);
  check("the shell checker reports the change, exit code 1", out.status === 1 && /was  A \$45 cart pays shipping/.test(out.stdout) && /now  A \$45 cart ships free/.test(out.stdout), out);
  out = spawnSync(process.execPath, [join(__dirname, "..", "dist", "receipt_cli.js"), loose, "--offline"], { encoding: "utf-8", cwd: project });
  check("without the blackboard, it checks the file itself and finds the change", out.status === 1 && /CHANGED/.test(out.stdout) && /free_shipping_min: 50/.test(out.stdout), out);
  out = cli(join(project, "shop/checkout.yaml"));
  check("a file that is not a receipt is refused, exit code 2", out.status === 2, out);
  const list = await c5.call("bb_check_receipt", { blackboard_id: bb12 });
  check("receipts can be listed", list.receipts?.length === 1, list);
  const memoPath = join(project, "memo.html");
  const mx = await c5.call("bb_export", { blackboard_id: bb12, path: memoPath, format: "memo", memo: { to: "Ops", re: "Shipping for a $45 cart" } });
  const memoHtml = readFileSync(memoPath, "utf-8");
  check("the memo export writes a self-contained page", mx.format === "memo" && memoHtml.includes("Memorandum") && !/<script[^>]+src=|<link[^>]+href=/.test(memoHtml), mx);
  check("it carries what each paragraph said when written and now", memoHtml.includes("A $45 cart pays shipping.") && memoHtml.includes("A $45 cart ships free.") && memoHtml.includes(rc.receipt), null);

  console.log("\n13. A rule's conclusion that quotes its input's source line follows it too");
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 50\nzone_west_rate: 6.50\n");
  const { blackboard_id: bb13 } = await c5.call("bb_create", { task: "rule with its own witness" });
  const t1 = await c5.call("bb_add_entries", { blackboard_id: bb13, entries: [
    { label: "Free shipping from $50", content: "Free shipping starts at $50 (free_shipping_min: 50).", value: { name: "free_shipping_min", is: 50 }, witness: { kind: "file", target: "shop/checkout.yaml", expect: "free_shipping_min: 50" }, confidence: 0.95 },
  ] });
  const t2 = await c5.call("bb_add_entries", { blackboard_id: bb13, entries: [
    { type: "calculation", label: "$45 cart and free shipping", content: "A $45 cart does not ship free: 45 is below the minimum of 50.", rule: { expr: "cart_total >= free_shipping_min", given: { cart_total: 45 }, says: { true: "A $45 cart ships free.", false: "A $45 cart does not ship free: 45 is below the minimum of 50." } }, witness: { kind: "file", target: "shop/checkout.yaml", expect: "free_shipping_min: 50" }, confidence: 0.9 },
    { label: "West zone rate", content: "The west zone rate is 6.50 (zone_west_rate: 6.50).", witness: { kind: "file", target: "shop/checkout.yaml", expect: "zone_west_rate: 6.50" }, confidence: 0.95 },
  ] });
  const ruleId = t2.created_entries[0].id, zoneId = t2.created_entries[1].id;
  check("the rule's conclusion carries its own witness", t2.created_entries[0].witness?.state === "holds", t2);
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 40\nzone_west_rate: 6.50\n");
  st = await c5.call("bb_get_state", { blackboard_id: bb13 });
  const ruleNow = byId(st, ruleId);
  check("the conclusion is worked out again and is not stale", ruleNow?.status === "active" && ruleNow?.content === "A $45 cart ships free.", ruleNow);
  check("its witness follows the input to the new line", ruleNow?.witness?.state === "holds" && /followed it/.test(ruleNow?.witness?.detail ?? ""), ruleNow?.witness);
  check("no re-verify signal is left open for it", !(st.signals ?? []).some(s => s.status === "open" && (s.entry_ids ?? s.entries ?? []).includes?.(ruleId)), st.signals);
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 40\nzone_west_rate: 6.50\n");
  const t3 = await c5.call("bb_add_entries", { blackboard_id: bb13, entries: [
    { type: "calculation", label: "$42 cart", content: "", rule: { expr: "cart_total >= free_shipping_min", given: { cart_total: 42, free_shipping_min: 40 }, says: { true: "A $42 cart ships free.", false: "A $42 cart pays shipping." } }, confidence: 0.9 },
    { type: "calculation", label: "what if the minimum were 45", content: "", rule: { expr: "cart_total >= free_shipping_min", given: { cart_total: 42, free_shipping_min: 45 }, says: { true: "yes", false: "no" } }, confidence: 0.9 },
  ] });
  const linkedId = t3.created_entries[0].id, whatIfId = t3.created_entries[1].id;
  check("a fixed input that repeats a board value is linked to it", !("free_shipping_min" in (t3.created_entries[0].rule?.given ?? {})) && (t3.created_entries[0].derived_from ?? []).includes(t1.created_entries[0].id), t3.created_entries[0]);
  check("a fixed input with a different value is kept as a what-if", t3.created_entries[1].rule?.given?.free_shipping_min === 45, t3.created_entries[1]);
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 45\nzone_west_rate: 6.50\n");
  st = await c5.call("bb_get_state", { blackboard_id: bb13 });
  check("so the linked rule re-runs when the source changes", byId(st, linkedId)?.content === "A $42 cart pays shipping.", byId(st, linkedId));
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 45\nzone_west_rate: 7.25\n");
  st = await c5.call("bb_get_state", { blackboard_id: bb13 });
  check("a changed line that no rule input explains still breaks its witness", byId(st, zoneId)?.status === "stale", byId(st, zoneId));
  check("and the rule's conclusion still holds", byId(st, ruleId)?.status === "active", byId(st, ruleId));

  console.log("\n14. The same, when the conclusion quotes a registered copy and names the live file");
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 50\nzone_west_rate: 6.50\n");
  const { blackboard_id: bb14 } = await c5.call("bb_create", { task: "snapshot plus live file" });
  const snap = await c5.call("bb_add_document", { blackboard_id: bb14, name: "shop/checkout.yaml", text: "free_shipping_min: 50\nzone_west_rate: 6.50\n" });
  await c5.call("bb_add_entries", { blackboard_id: bb14, entries: [
    { label: "Free shipping from $50", content: "shop/checkout.yaml sets free_shipping_min to 50.", value: { name: "free_shipping_min", is: 50 }, witness: { kind: "file", target: "shop/checkout.yaml", expect: "free_shipping_min: 50" }, confidence: 0.95 },
  ] });
  const snapAdd = await c5.call("bb_add_entries", { blackboard_id: bb14, entries: [
    { type: "calculation", label: "$45 cart does not ship free", content: "A $45 cart does not ship free, since 45 < free_shipping_min (50) per shop/checkout.yaml.", source: { document: snap.doc_id, evidence: "free_shipping_min: 50" }, rule: { expr: "cart_total >= free_shipping_min", given: { cart_total: 45 }, says: { true: "A $45 cart ships free.", false: "A $45 cart does not ship free." } }, witness: { kind: "source", target: snap.doc_id, expect: "free_shipping_min: 50" }, confidence: 0.9 },
  ] });
  const snapRule = snapAdd.created_entries[0];
  check("the conclusion's witness watches the live file, not the copy", snapRule.witness?.kind === "file" && snapRule.witness.target === "shop/checkout.yaml", snapRule.witness);
  writeFileSync(join(project, "shop/checkout.yaml"), "free_shipping_min: 40\nzone_west_rate: 6.50\n");
  st = await c5.call("bb_get_state", { blackboard_id: bb14 });
  check("after the file changes, it is worked out again and not stale", byId(st, snapRule.id)?.status === "active" && byId(st, snapRule.id)?.content === "A $45 cart ships free.", byId(st, snapRule.id));
  console.log("\n15. Deadlines: dates are followed in a Word contract, and worked out by rule");
  // A minimal .docx: a zip with one stored file, one <w:p> per paragraph.
  const wordFile = paras => {
    const xml = Buffer.from(`<?xml version="1.0"?><w:document><w:body>${paras.map(p => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`);
    const name = Buffer.from("word/document.xml");
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(xml.length, 18); local.writeUInt32LE(xml.length, 22); local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt32LE(xml.length, 20); dir.writeUInt32LE(xml.length, 24); dir.writeUInt16LE(name.length, 28);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + xml.length, 16);
    return Buffer.concat([local, name, xml, dir, name, end]);
  };
  const contract = (term, notice) => wordFile([
    "Supply Agreement",
    `4.1 The Initial Term ends on ${term}.`,
    `4.2 This Agreement renews for a further 24 months unless either party gives written notice of non-renewal at least ${notice} days before the end of the Initial Term.`,
    "3.1 Invoices are payable within 45 days of receipt.",
  ]);
  const file = "contracts/supply.docx";
  mkdirSync(join(project, "contracts"), { recursive: true });
  writeFileSync(join(project, file), contract("30 June 2027", "sixty (60)"));
  const { blackboard_id: bb15 } = await c5.call("bb_create", { task: "notice deadline" });
  const dates1 = await c5.call("bb_add_entries", { blackboard_id: bb15, entries: [
    { label: "Term ends 30 June 2027", content: "The Initial Term ends on 30 June 2027.", value: { name: "term_end", is: "30 June 2027" }, witness: { kind: "file", target: file, expect: "The Initial Term ends on 30 June 2027" }, confidence: 0.95 },
    { label: "60 days' notice", content: "Notice of non-renewal must be given at least 60 days before the end of the Initial Term.", value: { name: "notice_days", is: 60 }, witness: { kind: "file", target: file, expect: "at least sixty (60) days before" }, confidence: 0.95 },
    { label: "Invoices: 45 days", content: "Invoices are payable within 45 days of receipt.", value: { name: "payment_days", is: 45 }, witness: { kind: "file", target: file, expect: "within 45 days of receipt" }, confidence: 0.95 },
  ] });
  const [termId, noticeId, payId] = dates1.created_entries.map(e => e.id);
  check("facts can be witnessed in a Word file", dates1.created_entries.every(e => e.witness?.state === "holds" && e.value?.tracked) && !dates1.live_witness?.value_errors, dates1);
  check("a date value is held as a date", dates1.created_entries[0].value.is === "2027-06-30", dates1.created_entries[0].value);
  const dates2 = await c5.call("bb_add_entries", { blackboard_id: bb15, entries: [
    { type: "calculation", label: "Last day for notice", content: "", rule: { name: "last_day", expr: "term_end - notice_days", says: "The last day to give notice of non-renewal is {result}." }, confidence: 0.9 },
  ] });
  const lastId = dates2.created_entries[0].id;
  check("the deadline is worked out", dates2.created_entries[0].content === "The last day to give notice of non-renewal is 1 May 2027.", dates2);
  const dates3 = await c5.call("bb_add_entries", { blackboard_id: bb15, entries: [
    { type: "calculation", label: "Is a 15 April notice in time?", content: "", rule: { expr: "sent <= last_day", given: { sent: "15 April 2027" }, says: { true: "A notice given on 15 April 2027 is in time.", false: "A notice given on 15 April 2027 is too late." } }, confidence: 0.9 },
    { type: "strategy", label: "Diary the deadline", content: "Remind the client in the last week of April.", derived_from: [lastId], confidence: 0.8 },
  ] });
  const [inTimeId, diaryId] = dates3.created_entries.map(e => e.id);
  check("a date given in words is compared as a date", byId({ entries: dates3.created_entries }, inTimeId)?.content.endsWith("is in time."), dates3);

  writeFileSync(join(project, file), contract("30 June 2027", "ninety (90)"));
  st = await c5.call("bb_get_state", { blackboard_id: bb15 });
  check("60 to 90 days in the Word file moves the deadline", byId(st, lastId)?.content === "The last day to give notice of non-renewal is 1 April 2027." && byId(st, lastId)?.status === "active", byId(st, lastId));
  check("the notice period is revised, figure and words", byId(st, noticeId)?.value?.is === 90 && byId(st, noticeId)?.witness?.state === "holds", byId(st, noticeId));
  check("a notice that was in time is now too late", byId(st, inTimeId)?.content.endsWith("is too late."), byId(st, inTimeId));
  check("the diary note resting on it is flagged, not rewritten", byId(st, diaryId)?.status === "at_risk" && byId(st, diaryId)?.content === "Remind the client in the last week of April.", byId(st, diaryId));
  const clash = notice => wordFile(["2. The Term ends on 31 May 2027 and renews for one year unless either party gives 30 days' written notice before it ends.", `4. The Provider shall delete Customer data within ${notice} days after the end of the Term.`]);
  writeFileSync(join(project, "contracts/msa.docx"), clash(30));
  const msa = await c5.call("bb_add_entries", { blackboard_id: bb15, entries: [
    { label: "MSA notice", content: "Either party can stop renewal of the MSA with 30 days' written notice.", value: { name: "msa_notice", is: 30 }, witness: { kind: "file", target: "contracts/msa.docx", expect: "gives 30 days' written notice" }, confidence: 0.95 },
  ] });
  writeFileSync(join(project, "contracts/msa.docx"), clash(60));
  const msaState = await c5.call("bb_get_state", { blackboard_id: bb15 });
  check("the same number changing in an unrelated clause raises no alarm", byId(msaState, msa.created_entries[0].id)?.status === "active" && !byId(msaState, msa.created_entries[0].id)?.revised, byId(msaState, msa.created_entries[0].id));
  check("clauses that did not change are left alone", [termId, payId].every(id => byId(st, id)?.status === "active" && !byId(st, id)?.revised), st.entries);

  writeFileSync(join(project, file), contract("30 September 2027", "ninety (90)"));
  st = await c5.call("bb_get_state", { blackboard_id: bb15 });
  check("a moved end date is followed too", byId(st, termId)?.content === "The Initial Term ends on 30 September 2027." && byId(st, lastId)?.content.includes("2 July 2027"), byId(st, lastId));
  writeFileSync(join(project, file), contract("30 September 2027", "sixty (30)"));
  st = await c5.call("bb_get_state", { blackboard_id: bb15 });
  check("words and figure that disagree are flagged, not guessed", byId(st, noticeId)?.status === "stale", byId(st, noticeId));

  console.log("\n16. One clause, several values");
  const clause = (end, n) => `The Term ends on ${end} and renews for one year unless either party gives ${n} days' written notice before it ends.\n`;
  writeFileSync(join(project, "contracts/lease.txt"), clause("June 30, 2027", 30));
  const { blackboard_id: bb16 } = await c5.call("bb_create", { task: "one clause" });
  const clause1 = await c5.call("bb_add_entries", { blackboard_id: bb16, entries: [
    { label: "Term ends June 30, 2027", content: "The Term ends on June 30, 2027.", value: { name: "term_end", is: "June 30, 2027" }, witness: { kind: "file", target: "contracts/lease.txt", expect: "The Term ends on June 30, 2027" }, confidence: 0.95 },
    { label: "30 days' notice", content: "Either party may stop renewal with 30 days' written notice.", value: { name: "notice_days", is: 30 }, witness: { kind: "file", target: "contracts/lease.txt", expect: "gives 30 days' written notice" }, confidence: 0.95 },
    { label: "Renews for one year", content: "The lease renews automatically for one year.", witness: { kind: "file", target: "contracts/lease.txt", expect: "renews for one year unless" }, confidence: 0.95 },
  ] });
  const [endId, daysId, renewId] = clause1.created_entries.map(e => e.id);
  const clause2 = await c5.call("bb_add_entries", { blackboard_id: bb16, entries: [
    { type: "calculation", label: "Deadline", content: "", rule: { expr: "term_end - notice_days", says: "Give notice by {result}." }, confidence: 0.9 },
  ] });
  const dlId = clause2.created_entries[0].id;
  check("the answer is written in the contract's date style", clause2.created_entries[0].content === "Give notice by May 31, 2027.", clause2);
  writeFileSync(join(project, "contracts/lease.txt"), clause("June 30, 2027", 45));
  st = await c5.call("bb_get_state", { blackboard_id: bb16 });
  check("changing 30 days leaves June 30 alone", byId(st, daysId)?.value?.is === 45 && byId(st, endId)?.content === "The Term ends on June 30, 2027.", st.entries);
  check("facts beside the changed value still hold", [endId, renewId].every(id => byId(st, id)?.status === "active"), st.entries);
  check("and the deadline follows", byId(st, dlId)?.content === "Give notice by May 16, 2027.", byId(st, dlId));
  writeFileSync(join(project, "contracts/lease.txt"), clause("July 31, 2027", 60));
  st = await c5.call("bb_get_state", { blackboard_id: bb16 });
  check("two values changed in one clause are both followed", byId(st, endId)?.value?.is === "2027-07-31" && byId(st, daysId)?.value?.is === 60 && byId(st, dlId)?.content === "Give notice by June 1, 2027.", st.entries);
  writeFileSync(join(project, "contracts/lease.txt"), clause("July 31, 2027", 60).replace("either party gives", "the Tenant gives"));
  st = await c5.call("bb_get_state", { blackboard_id: bb16 });
  check("a change of wording is still flagged", byId(st, daysId)?.status === "stale", byId(st, daysId));
  const mixed = await c5.call("bb_add_entries", { blackboard_id: bb16, entries: [
    { type: "calculation", label: "Bad", content: "x", rule: { expr: "term_end > notice_days" }, confidence: 0.5 },
  ] });
  check("comparing a date with a number is refused with a reason", /not a date/.test(JSON.stringify(mixed.live_witness?.value_errors ?? "")), mixed);
  console.log("\n17. As a real agent records it: a registered copy, a typed-in number, prose with old figures");
  mkdirSync(join(project, "matter"), { recursive: true });
  const matter = n => ["Supply Agreement", "4.1 The Initial Term ends on 30 June 2027.", `4.2 This Agreement renews for a further term of 24 months unless either party gives written notice of non-renewal at least ${n} days before the end of the Initial Term.`, "3.1 Invoices are payable within 45 days of receipt."];
  writeFileSync(join(project, "matter/agreement.docx"), wordFile(matter(60)));
  const { blackboard_id: bb17 } = await c5.call("bb_create", { task: "as an agent" });
  const { doc_id: copy17 } = await c5.call("bb_add_document", { blackboard_id: bb17, name: "agreement.docx", text: matter(60).join("\n") });
  const real1 = await c5.call("bb_add_entries", { blackboard_id: bb17, entries: [
    { label: "Term ends 30 June 2027", content: "Clause 4.1: the Initial Term ends on 30 June 2027.", source: { document: copy17, evidence: "The Initial Term ends on 30 June 2027." }, value: { name: "initial_term_end", is: "30 June 2027" }, confidence: 0.95 },
    { label: "Notice", content: "Clause 4.2: renews for 24 months unless either party gives notice at least 60 days before the end of the Initial Term.", source: { document: copy17, evidence: "unless either party gives written notice of non-renewal at least 60 days before the end of the Initial Term" }, confidence: 0.95 },
  ] });
  const [t17, n17] = real1.created_entries.map(e => e.id);
  check("a quote from a registered copy of a project file is witnessed on the file", real1.created_entries.every(e => e.witness?.kind === "file" && e.witness.target === "matter/agreement.docx"), real1.created_entries);
  const real2 = await c5.call("bb_add_entries", { blackboard_id: bb17, entries: [
    { type: "calculation", label: "Last notice day 1 May 2027", content: "Last day to give notice: Saturday 1 May 2027, being 60 days before 30 June 2027. Serve early.", derived_from: [t17, n17], rule: { name: "last_notice_day", expr: "initial_term_end - 60" }, confidence: 0.9 },
    { type: "strategy", label: "Reminder", content: "Diary reminder: Saturday 17 April 2027.", rule: { expr: "last_notice_day - 14" }, confidence: 0.9 },
  ] });
  const [l17, r17] = real2.created_entries.map(e => e.id);
  check("a source's number typed into a rule is linked to the fact that states it", real2.live_witness?.linked_numbers?.length === 1 && real2.live_witness.linked_numbers[0].fact === n17, real2.live_witness);
  writeFileSync(join(project, "matter/agreement.docx"), wordFile(matter(90)));
  st = await c5.call("bb_get_state", { blackboard_id: bb17 });
  check("so the deadline follows the amended file", byId(st, l17)?.value?.is === "2027-04-01" && byId(st, l17)?.label === "Last notice day 1 April 2027", byId(st, l17));
  check("prose around it is kept as history, not patched into a false statement", /^Now 1 April 2027, was 1 May 2027 .*As first written: Last day to give notice: Saturday 1 May 2027, being 60 days/.test(byId(st, l17)?.content ?? ""), byId(st, l17)?.content);
  check("a bare date is rewritten, weekday included", byId(st, r17)?.content === "Diary reminder: Thursday 18 March 2027.", byId(st, r17)?.content);
  const worded = await c5.call("bb_add_entries", { blackboard_id: bb17, entries: [
    { type: "calculation", label: "Last day: 1 April 2027", content: "", rule: { expr: `initial_term_end - ${real2.live_witness.linked_numbers[0].name}`, says: "Give notice by {result}, being 90 days before the Term ends." }, confidence: 0.9 },
  ] });
  writeFileSync(join(project, "matter/agreement.docx"), wordFile(matter(120)));
  st = await c5.call("bb_get_state", { blackboard_id: bb17 });
  const w17 = byId(st, worded.created_entries[0].id);
  check("wording that quotes the input moves with it, and so does the label", w17?.content === "Give notice by 2 March 2027, being 120 days before the Term ends." && w17?.label === "Last day: 2 March 2027", w17);
  const { blackboard_id: bb18 } = await c5.call("bb_create", { task: "read by path" });
  const parties = extra => ["Lease between Sandford Estates (Landlord) and Tidewater Books (Tenant), dated 4 March 2025" + extra + ".", "The rent is GBP 48,000 a year."];
  writeFileSync(join(project, "matter/lease.docx"), wordFile(parties("")));
  const byPath = await c5.call("bb_add_document", { blackboard_id: bb18, path: "matter/lease.docx" });
  check("the server reads a Word file by path and returns its text", byPath.text?.trim() === parties("").join("\n") && byPath.name === "matter/lease.docx", byPath);
  check("a path outside the project is refused", /outside the project/.test(JSON.stringify(await c5.call("bb_add_document", { blackboard_id: bb18, path: "../../etc/hosts" }))));
  const lease18 = await c5.call("bb_add_entries", { blackboard_id: bb18, entries: [
    { label: "Parties", content: "Sandford Estates (Landlord) lets to Tidewater Books (Tenant) by a lease dated 4 March 2025.", source: { document: byPath.doc_id, evidence: parties("")[0] }, confidence: 0.95 },
  ] });
  const p18 = lease18.created_entries[0].id;
  writeFileSync(join(project, "matter/lease.docx"), wordFile(parties(", as amended and restated on 18 December 2026")));
  st = await c5.call("bb_get_state", { blackboard_id: bb18 });
  check("a recital that only gained an amendment note still holds", byId(st, p18)?.status === "active", byId(st, p18));
  writeFileSync(join(project, "matter/lease.docx"), wordFile([parties(", as amended and restated on 18 December 2026")[0].replace("Tidewater Books", "Harrow Books"), parties("")[1]]));
  st = await c5.call("bb_get_state", { blackboard_id: bb18 });
  check("a changed party is still caught", byId(st, p18)?.status === "stale", byId(st, p18));

  c5.close();

  rmSync(project, { recursive: true, force: true });
  console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
