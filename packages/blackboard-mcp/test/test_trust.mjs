// Tests for evidence checking, safe concurrent writes and independent support.
// Runs against real server processes over stdio, in a temporary project directory.
import { spawn } from "child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, utimesSync, existsSync } from "fs";
import { hostname, tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { checkQuote } from "../dist/evidence.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const dir = mkdtempSync(join(tmpdir(), "bb-trust-"));
let pass = 0, fail = 0;
function check(label, ok, detail) {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}: ${label}${ok || detail === undefined ? "" : ` (got ${JSON.stringify(detail)})`}`);
}

const open = [];
async function session(env = {}) {
  const p = spawn("node", [SERVER], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, BLACKBOARD_MCP_OUTPUT: "json", ...env },
  });
  open.push(p);
  let buf = "", n = 0;
  const waiting = new Map();
  p.stdout.on("data", d => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const line = buf.slice(0, i);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    }
  });
  const send = m => p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const request = (method, params) => new Promise(r => { waiting.set(++n, r); send({ id: n, method, params }); });
  await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  send({ method: "notifications/initialized" });
  return async (name, args) => {
    const m = await request("tools/call", { name, arguments: args });
    const t = m.result?.content?.[0]?.text ?? "";
    try { return JSON.parse(t); } catch { return t; }
  };
}

const TEXT = `# Terms
The supplier shall give 130 days’ written notice before termination.
The fee is $12.3 million, or 1,500 per seat. Uptime was 99.95% in Q1.
The buyer may not assign this agree­ment without prior written consent of the supplier.
See Section 4 for details. It is **materially** in line with the:Guidelines (as amended), at $5 million, a margin of -7.5% and a loss of (42). Do not rely on the summary alone when citing this contract. “Force majeure” – as defined below – applies.
उपभोक्ता को सूचना दी जाएगी।`;

function quotes() {
  console.log("Quote checking");
  const doc = { id: "doc_1", name: "contract", text: TEXT };
  const cases = [
    ["exact quote", "give 130 days’ written notice", "verified"],
    ["case, straight quotes and line breaks", "GIVE 130 DAYS'\n  written notice", "verified"],
    ["soft hyphen in source", "assign this agreement without", "verified"],
    ["single common word", "the", "too_short"],
    ["three filler words", "as of the", "not_found"],
    ["two words", "written notice", "too_short"],
    ["trivial ellipsis", "the ... the", "too_short"],
    ["short figure", "99.95%", "verified"],
    ["opposite word", "The buyer may not assign this agreement with prior written consent of the supplier", "altered"],
    ["dash and quote styles", "\"Force majeure\" - as defined", "verified"],
    ["non-Latin script", "सूचना दी जाएगी", "verified"],
    ["non-Latin word cut short", "सूचना दी जाएग", "not_found"],
    ["locator that also appears in the text", "Section 4", "locator"],
    ["number cut from a longer number", "30 days' written notice", "not_found"],
    ["decimal cut from a longer decimal", "2.3 million", "not_found"],
    ["fraction after a decimal point", "3 million", "not_found"],
    ["part of a thousands number", "500 per seat", "not_found"],
    ["number truncated at the end", "Uptime was 99", "not_found"],
    ["part of a word", "ermination", "not_found"],
    ["changed number", "The supplier shall give 90 days written notice before termination", "altered"],
    ["dropped negation", "The buyer may assign this agreement without prior written consent of the supplier", "altered"],
    ["negation dropped near the start", "Buyer may assign this agreement without prior written consent of the supplier", "altered"],
    ["negation dropped as second word", "Do rely on the summary alone when citing this contract", "altered"],
    ["shall became may", "The supplier may give 130 days written notice before termination", "altered"],
    ["invented quote", "may terminate immediately with no liability", "not_found"],
    ["one ordinary word differs", "The buyer may not assign this contract without prior written consent of the supplier", "altered"],
    ["ellipsis, parts in order", "The supplier shall give ... before termination", "shortened"],
    ["ellipsis, parts out of order", "before termination ... The supplier shall give", "not_found"],
    ["punctuation and Markdown differ", "It is materially in line with the Guidelines, as amended", "verified"],
    ["currency changed", "as amended, at ₹5 million, a margin", "altered"],
    ["minus sign dropped", "a margin of 7.5% and a loss", "altered"],
    ["accounting negative dropped", "and a loss of 42", "altered"],
    ["page locator", "p. 12", "locator"],
    ["clause locator", "Clause 7.2(a)", "locator"],
    ["empty", "", "no_quote"],
    ["punctuation only", "...", "no_quote"],
  ];
  for (const [label, q, want] of cases) {
    const got = checkQuote(doc, q);
    check(`${label} -> ${want}`, got.status === want, got);
  }
  check("changed number shows what the source says",
    checkQuote(doc, "The supplier shall give 90 days written notice before termination").nearest?.includes("130"));
  const big = { id: "d", name: "big", text: "lorem ipsum dolor sit amet ".repeat(100_000) };
  const t = Date.now();
  checkQuote(big, "a missing quote about something else entirely");
  check("missing quote in a 500,000-word document under 3s", Date.now() - t < 3000, Date.now() - t);
}

async function evidence() {
  console.log("Evidence through the server");
  const call = await session();
  const id = (await call("bb_create", { task: "evidence" })).blackboard_id;
  const add = entries => call("bb_add_entries", { blackboard_id: id, entries });
  await call("bb_add_document", { blackboard_id: id, name: "contract", text: TEXT });
  await call("bb_mark_read", { blackboard_id: id, doc_id: "doc_1" });
  const r = await add([
    { content: "real", confidence: 0.9, source: { document: "doc_1", evidence: "130 days’ written notice" } },
    { content: "fake", confidence: 0.9, source: { document: "doc_1", evidence: "no notice is needed" } },
    { content: "no doc", confidence: 0.9, source: { document: "doc_99", evidence: "x" } },
    { content: "by name", confidence: 0.9, source: { document: "contract", evidence: "Uptime was 99.95%" } },
    { type: "analysis", content: "own reasoning", confidence: 0.9 },
    { content: "fact with no source", confidence: 0.9 },
    { content: "trivial quote", confidence: 0.9, source: { document: "doc_1", evidence: "the" } },
  ]);
  const st = r.created_entries.map(e => e.evidence_check?.status);
  check("each entry reports its result", JSON.stringify(st) === JSON.stringify(["verified", "not_found", "unknown_document", "verified", "no_source", "no_source", "too_short"]), st);
  let c = await call("bb_convergence", { blackboard_id: id });
  check("fake quotes block convergence", c.converged === false && c.unverified_entries.length === 4, c.blockers);
  const s = await call("bb_synthesis", { blackboard_id: id });
  check("fake quotes are kept out of must-include", s.must_include_entries.every(e => !["fake", "no doc", "fact with no source", "trivial quote"].includes(e.content)) && s.must_include_entries.length === 2);
  check("reasoning with no source is listed under caution", s.caution_entries.length === 1 && s.caution_entries[0].id === "e5");
  check("they are reported separately", s.unverified_entries.length === 4);
  const warn = await session({ BLACKBOARD_EVIDENCE: "warn" });
  c = await warn("bb_convergence", { blackboard_id: id });
  check("warn mode reports without blocking", c.converged === true && c.unverified_entries.length === 4, c.blockers);
  check("reasoning with no source is a warning, not a block", c.evidence_warnings.some(w => w.entry_id === "e5" && w.status === "no_source"));
  await add([
    { content: "corrected", supersedes_entries: ["e2", "e3", "e6", "e7"], source: { document: "doc_1", evidence: "shall give 130 days’ written notice" } },
  ]);
  c = await call("bb_convergence", { blackboard_id: id });
  check("a corrected entry clears the block", c.converged === true, c.blockers);
  await add([{ content: "basis", supports_entries: ["e5"], source: { document: "doc_1", evidence: "Uptime was 99.95%" } }]);
  c = await call("bb_convergence", { blackboard_id: id });
  check("the warning clears once a finding supports it", !c.evidence_warnings.some(w => w.entry_id === "e5"));
  const bare = (await call("bb_create", { task: "no documents" })).blackboard_id;
  await call("bb_add_entries", { blackboard_id: bare, entries: [{ content: "noted from the codebase" }] });
  c = await call("bb_convergence", { blackboard_id: bare });
  check("a board with no documents still works, with a warning", c.converged === true && c.evidence_warnings.length === 1, c.blockers);
  check("and its findings stay in the answer", (await call("bb_synthesis", { blackboard_id: bare })).must_include_entries.length === 1);
  const x = await call("bb_export", { blackboard_id: id });
  check("export shows the result", readFileSync(x.path, "utf-8").includes("quote NOT found in document"));
  const rich = await session({ BLACKBOARD_MCP_OUTPUT: "rich" });
  await add([{ content: "bad", source: { document: "doc_1", evidence: "give 90 days’ written notice" } }]);
  const text = await rich("bb_convergence", { blackboard_id: id });
  check("text output names the entry and the real wording", text.includes("Unverified Evidence") && text.includes("130 days"), text);
}

async function influence() {
  console.log("What unproven entries can do to others");
  const call = await session(), warn = await session({ BLACKBOARD_EVIDENCE: "warn" });
  const real = { content: "true", confidence: 0.9, source: { document: "doc_1", evidence: "shall give 130 days’ written notice" } };
  const fake = { document: "doc_1", evidence: "no notice is needed" };
  const board = async (entry, use = call) => {
    const id = (await call("bb_create", { task: "influence" })).blackboard_id;
    await call("bb_add_document", { blackboard_id: id, name: "contract", text: TEXT });
    await call("bb_mark_read", { blackboard_id: id, doc_id: "doc_1" });
    await call("bb_add_entries", { blackboard_id: id, entries: [real] });
    await call("bb_add_signal", { blackboard_id: id, signal_type: "question", content: "q", priority: "critical" });
    const r = await use("bb_add_entries", { blackboard_id: id, entries: [].concat(entry) });
    const st = await call("bb_get_state", { blackboard_id: id, entry_status: "active,disputed,superseded" });
    const conv = await call("bb_convergence", { blackboard_id: id });
    return { r, e1: st.entries.find(e => e.id === "e1"), entries: st.entries, open: st.signals.length, conv };
  };
  let b = await board({ content: "x", contradicts_entries: ["e1"], source: fake });
  check("a fake entry can't dispute a finding", b.e1.status === "active" && b.e1.confidence === 0.9, b.e1);
  check("the caller is told what was not applied", b.r.withheld_effects?.[0]?.effect === "contradicts", b.r);
  b = await board({ content: "x", supersedes_entries: ["e1"], source: fake });
  check("a fake entry can't replace a finding", b.e1.status === "active");
  b = await board({ content: "x", addresses_signals: ["s1"], source: fake });
  check("a fake entry can't close a question", b.open === 1);
  b = await board({ type: "analysis", content: "x", supersedes_entries: ["e1"] });
  check("unsourced reasoning can't replace a sourced finding", b.e1.status === "active");
  b = await board({ content: "x", supersedes_entries: ["e1"], source: { document: "doc_1", evidence: "p. 12" } });
  check("a page number can't replace a sourced finding", b.e1.status === "active");
  b = await board({ content: "x", supersedes_entries: ["e1"], contradicts_entries: [], addresses_signals: ["s1"], source: { document: "doc_1", evidence: "Uptime was 99.95%" } });
  check("a verified entry can still replace and close", b.e1.status === "superseded" && b.open === 0 && !b.r.withheld_effects);
  b = await board({ content: "x", contradicts_entries: ["e1"], source: { document: "doc_1", evidence: "Uptime was 99.95%" } });
  check("a verified entry can still dispute", b.e1.status === "disputed");
  b = await board({ type: "gap", content: "x", contradicts_entries: ["e1"], supersedes_entries: ["e1"], addresses_signals: ["s1"] });
  check("a gap with no source can't dispute, replace or close", b.e1.status === "active" && b.open === 1 && b.r.withheld_effects?.length === 3, b.r);
  check("the gap itself is kept without a warning", b.entries.length === 2 && !b.conv.evidence_warnings?.some(w => w.entry_id === "e2"), b.conv);
  b = await board({ type: "gap", content: "x", addresses_signals: ["s1"], source: { document: "doc_1", evidence: "Uptime was 99.95%" } });
  check("a gap with a verified quote can still close a question", b.open === 0);
  b = await board({ type: "analysis", content: "x", contradicts_entries: ["e1"] });
  check("reasoning can still dispute a finding, which blocks convergence", b.e1.status === "disputed" && !b.conv.converged, b.e1);
  b = await board({ content: "no notice", supersedes_entries: ["e1"], source: { document: "doc_1", evidence: "The supplier shall ... notice" } });
  check("a shortened quote can't replace a finding with a full one", b.e1.status === "active", b.entries);
  b = await board({ type: "analysis", content: "x", addresses_signals: ["s1"] });
  check("reasoning can still answer a question", b.open === 0);
  b = await board({ content: "x", supersedes_entries: ["e2"], source: { document: "doc_1", evidence: "Uptime was 99.95%" } });
  check("an entry can't replace itself", b.entries.find(e => e.id === "e2").status === "active");
  b = await board({ content: "x", supersedes_entries: ["e1"], source: fake }, warn);
  check("warn mode keeps the old behaviour", b.e1.status === "superseded");
  b = await board([{ type: "analysis", content: "claim" }, { content: "x", supports_entries: ["e2"], source: fake }]);
  check("fake support doesn't clear the no-source warning", b.conv.evidence_warnings.some(w => w.entry_id === "e2"));
  b = await board([{ type: "analysis", content: "a", supports_entries: ["e3"] }, { type: "analysis", content: "b", supports_entries: ["e2"] }]);
  check("circular support doesn't clear the warning", b.conv.evidence_warnings.length === 2, b.conv.evidence_warnings);
}

async function omission() {
  console.log("Words hidden by an ellipsis");
  const call = await session();
  const id = (await call("bb_create", { task: "omission" })).blackboard_id;
  await call("bb_add_document", { blackboard_id: id, name: "licence", text: "The licence is not transferable to any third party." });
  await call("bb_add_entries", { blackboard_id: id, entries: [{ content: "The licence is transferable", confidence: 0.9, source: { document: "doc_1", evidence: "The licence is ... transferable to any third party" } }] });
  const s = await call("bb_synthesis", { blackboard_id: id });
  check("it needs caution, and is not must-include", s.must_include_entries.length === 0 && s.caution_entries.length === 1, s);
  check("the full wording is shown", s.caution_entries[0]?.evidence_check?.nearest?.includes("not transferable"), s.caution_entries);
}

async function support() {
  console.log("Independent support");
  const call = await session();
  const id = (await call("bb_create", { task: "support" })).blackboard_id;
  for (const [name, text] of [["a", "Sales doubled this year."], ["b", "Sales doubled this year, auditors said."], ["copy of a", "Sales  doubled this year."]])
    await call("bb_add_document", { blackboard_id: id, name, text });
  const add = (document, supports = ["e1", "e1"], evidence = "sales doubled this year") =>
    call("bb_add_entries", { blackboard_id: id, entries: [{ content: "x", confidence: 0.5, supports_entries: supports, ...(document ? { source: { document, evidence } } : {}) }] });
  const conf = async () => (await call("bb_get_state", { blackboard_id: id })).entries.find(e => e.id === "e1").confidence.toFixed(2);
  await add("doc_1", []);
  await add("doc_1"); check("same source adds nothing", await conf() === "0.50", await conf());
  await add("doc_3"); check("same text under another name adds nothing", await conf() === "0.50", await conf());
  await add(null); check("support with no source adds nothing", await conf() === "0.50", await conf());
  await add("doc_2", ["e1"], "sales tripled this year"); check("fake quote adds nothing", await conf() === "0.50", await conf());
  await add("doc_2"); check("a new, checked source adds confidence once", await conf() === "0.55", await conf());
  await add("doc_2"); check("repeating it adds nothing more", await conf() === "0.55", await conf());
}

async function concurrency() {
  console.log("Several sessions, one board");
  const N = 6, EACH = 25;
  const all = await Promise.all(Array.from({ length: N }, () => session()));
  const id = (await all[0]("bb_create", { task: "race" })).blackboard_id;
  const results = await Promise.all(all.flatMap((call, w) => Array.from({ length: EACH }, (_, i) =>
    call("bb_add_entries", { blackboard_id: id, entries: [{ content: `w${w}-${i}`, opens_questions: [`q${w}-${i}`] }] }))));
  const state = JSON.parse(readFileSync(join(dir, ".blackboard", id, "state.json"), "utf-8"));
  check(`all ${N * EACH} saves reported success`, results.every(r => r.created_entries?.length === 1));
  check("no finding was lost", new Set(state.entries.map(e => e.content)).size === N * EACH, state.entries.length);
  check("every entry ID is unique", new Set(state.entries.map(e => e.id)).size === N * EACH);
  check("every signal ID is unique", new Set(state.signals.map(s => s.id)).size === N * EACH);
  check("no lock is left behind", !existsSync(join(dir, ".blackboard", id, ".lock")));

  const lock = join(dir, ".blackboard", id, ".lock");
  writeFileSync(lock, "999999");
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const after = await Promise.all(all.map(call => call("bb_add_entries", { blackboard_id: id, entries: [{ content: "after crash" }] })));
  const n = JSON.parse(readFileSync(join(dir, ".blackboard", id, "state.json"), "utf-8")).entries.length;
  check("a crashed session's lock is cleared safely", after.every(r => r.created_entries) && n === N * EACH + N, n);

  const held = (pid, ageMs) => {
    writeFileSync(lock, JSON.stringify({ pid, host: hostname(), token: "other" }));
    const t = new Date(Date.now() - ageMs);
    utimesSync(lock, t, t);
  };
  const add = content => all[0]("bb_add_entries", { blackboard_id: id, entries: [{ content }] });
  const dead = spawn("node", ["-e", ""]);
  await new Promise(r => dead.on("exit", r));
  held(dead.pid, 0);
  const t0 = Date.now();
  check("a dead session's lock is cleared at once", (await add("after dead")).created_entries && Date.now() - t0 < 5000);
  held(process.pid, 11 * 60_000);
  check("a reused process ID can't block a board forever", (await add("after reuse")).created_entries);

  // The slow writer below blocks this process, so the other session acts while the lock is held.
  process.env.CLAUDE_PROJECT_DIR = dir;
  const { updateState, loadState } = await import("../dist/store.js");
  const contents = () => loadState(id).entries.map(e => e.content);
  let other;
  await updateState(id, bb => {
    const t = new Date(Date.now() - 60_000);
    utimesSync(lock, t, t);
    other = add("fast writer");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    bb.entries.push({ ...bb.entries[0], id: "e9999", content: "slow writer" });
  });
  await other;
  check("a slow writer keeps its lock, and both updates are saved", contents().includes("slow writer") && contents().includes("fast writer"), contents().slice(-3));
  const lost = await updateState(id, bb => { bb.entries.push({ ...bb.entries[0], content: "too late" }); held(1, 0); }).catch(e => e.message);
  check("a writer that lost its lock saves nothing and says so", String(lost).includes("Nothing was saved") && !contents().includes("too late"), lost);
  check("it leaves the new owner's lock alone", existsSync(lock));
  rmSync(lock);

  writeFileSync(lock, "1");
  const busy = await all[0]("bb_add_entries", { blackboard_id: id, entries: [{ content: "blocked" }] });
  check("a live lock gives a clear error, not a false success", typeof busy === "string" && busy.includes("Nothing was saved"), busy);
  rmSync(lock);
  const bad = await all[0]("bb_get_state", { blackboard_id: "../../etc" });
  check("board IDs can't leave the store", bad.error === "Blackboard not found", bad);
}

async function busyFiles() {
  console.log("Files that Windows reports as busy");
  const NODE_OPTIONS = `--import=${pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "busy_files.mjs"))}`;
  const all = await Promise.all([1, 2, 3].map(() => session({ NODE_OPTIONS, BB_TEST_BUSY: "sometimes" })));
  const id = (await all[0]("bb_create", { task: "busy" })).blackboard_id;
  const board = join(dir, ".blackboard", id);
  const results = await Promise.all(all.flatMap((call, w) => Array.from({ length: 10 }, (_, i) =>
    call("bb_add_entries", { blackboard_id: id, entries: [{ content: `w${w}-${i}` }] }))));
  const saved = () => JSON.parse(readFileSync(join(board, "state.json"), "utf-8")).entries;
  check("brief errors don't lose or fail a save", results.every(r => r.created_entries) && new Set(saved().map(e => e.id)).size === 30, saved().length);
  check("no lock or temporary file is left", readdirSync(board).join() === "state.json", readdirSync(board));

  const stuck = await session({ NODE_OPTIONS, BB_TEST_BUSY: "rename-always" });
  const r = await stuck("bb_add_entries", { blackboard_id: id, entries: [{ content: "never saved" }] });
  check("a lasting error is reported, not hidden", typeof r === "string" && r.includes("EPERM"), r);
  check("it leaves the board as it was, with no temporary file", saved().length === 30 && readdirSync(board).join() === "state.json", readdirSync(board));
}

console.log("=== Blackboard MCP Server - Trust Tests ===\n");
try {
  quotes();
  await Promise.all([evidence(), omission(), support(), influence()]);
  await concurrency();
  await busyFiles();
} finally {
  open.forEach(p => p.kill());
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
