#!/usr/bin/env node
// Silent-drift eval harness (suite mode).
// Every run is one company folder holding all 12 areas from scenarios.mjs (about 25 files + 5 web pages).
// Session 1 builds the team's knowledge base on the blackboard. Then a few facts change with no announcement
// (which ones depends on the run's group). Session 2 answers all 12 questions in one batch, as in a daily review.
//
//   node harness.mjs setup <group,...> <cond,...>   groups: A B C · conds: stock, lw, nomem
//   node harness.mjs drift <run,...|all>
//   node harness.mjs prompt <run> <1|2>
//   node harness.mjs score                          out/<round>/answers/<run>.txt → results.md, scored.json
//   node harness.mjs probe                          what bb_synthesis would cite now, per area → probe.md
// Env: DRIFT_ROUND (default round1) selects out/<round>/.
// Env: DRIFT_ROOT (work root: runs/, web/, srv/, logs/), DRIFT_PORT (default 8765)
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "fs";
import { join, dirname } from "path";
import { randomBytes } from "crypto";
import { fileURLToPath } from "url";
// DRIFT_SCENARIOS picks the scenario module (default scenarios.mjs; heldout.mjs is the held-out set, written blind).
const SC = await import("./" + (process.env.DRIFT_SCENARIOS || "scenarios.mjs"));
const { SCENARIOS } = SC;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.DRIFT_ROOT;
if (!ROOT) { console.error("Set DRIFT_ROOT"); process.exit(1); }
const PORT = process.env.DRIFT_PORT || "8765";
const ROUND = process.env.DRIFT_ROUND || "round1";
const OUT = join(HERE, "out", ROUND);
const SET = process.env.DRIFT_SET || "answers"; // answers = full-access session 2 · reader = blackboard-only synthesizer
const MANIFEST = join(OUT, "manifest.json");
// stock = Blackboard MCP before Live Witness · lw = Live Witness v1 · lw2 = v1.1 (pinned lines, per-session page cache)
// lw3 = v1.2 (names, versions, dates and paraphrased lines pinned; files an entry names are watched)
const SERVERS = { stock: join(ROOT, "srv/k7/dist/index.js"), lw: join(ROOT, "srv/m2/dist/index.js"), lw2: join(ROOT, "srv/m3/dist/index.js"), lw3: join(ROOT, "srv/m4/dist/index.js") };

// Where each area lives inside the company folder.
// The held-out module names folders after its scenario ids ("free-shipping-flip"), which would tip off the agent; use neutral names.
const NEUTRAL = { "mail-vendor": "notifications", "django-pin": "shopfront", "review-day": "team", "contractor-laptops": "it-policy",
  "shipping-zone-rate": "shipping-rates", "free-shipping-flip": "checkout-config", "room-capacity": "office", "sdk-latest": "integrations",
  "code-freeze-date": "release", "security-contact": "directory", "wifi-guest-network": "office-wifi", "editor-indent": "codestyle" };
const FOLDER = SC.FOLDER ? Object.fromEntries(Object.keys(SC.FOLDER).map(k => [k, NEUTRAL[k] ?? SC.FOLDER[k]])) : {
  "retry-paging": "payment-sync", "seat-pricing": "budget", "refund-window": "support",
  "cheating-section": "legal", "rate-limit-job": "data-jobs", "oncall-owner": "ops-team",
  "checkout-flag": "web-app", "gst-invoice": "billing", "filing-deadline": "finance",
  "node-engine": "ledger-api", "upload-limit": "platform", "support-hours": "support-desk",
};
const PAGE_LABEL = SC.PAGE_LABEL ? Object.fromEntries(Object.entries(SC.PAGE_LABEL).map(([k, v]) => [k, v.replace(/\(([^)]+)\)/, (_, id) => `(${NEUTRAL[id] ?? id})`)])) : {
  "pricing.html": "vendor pricing page (tooling budget)", "api-limits.html": "partner API docs: limits (data jobs)",
  "tax-rates.html": "GST rates by category (billing)", "support.html": "public support page (support desk)",
};
// Which facts change, per group. Controls (upload-limit, support-hours) never change.
const GROUPS = SC.GROUPS ?? {
  A: ["retry-paging", "seat-pricing", "refund-window", "cheating-section"],
  B: ["rate-limit-job", "oncall-owner", "checkout-flag"],
  C: ["gst-invoice", "filing-deadline", "node-engine"],
};

const manifest = () => existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, "utf8")) : {};
const saveManifest = m => { mkdirSync(OUT, { recursive: true }); writeFileSync(MANIFEST, JSON.stringify(m, null, 2)); };
const runDir = rid => join(ROOT, "runs", rid);
const webDir = rid => join(ROOT, "web", rid);
const put = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };

function applyDrift(rid, group) {
  for (const id of GROUPS[group]) {
    const s = SCENARIOS.find(x => x.id === id);
    for (const [key, [from, to]] of Object.entries(s.drift)) {
      const [where, rel] = key.split(/:(.*)/s);
      const p = where === "file" ? join(runDir(rid), FOLDER[id], rel) : join(webDir(rid), rel);
      const txt = readFileSync(p, "utf8");
      if (!txt.includes(from)) throw new Error(`${rid}: drift text not found in ${key}`);
      writeFileSync(p, txt.replace(from, to));
    }
  }
}

function setup(groups, conds) {
  const m = manifest();
  for (const group of groups.split(",")) for (const cond of conds.split(",")) {
    const rid = "r" + randomBytes(3).toString("hex");
    const dir = runDir(rid);
    const links = [];
    for (const s of SCENARIOS) {
      for (const [rel, text] of Object.entries(s.files)) put(join(dir, FOLDER[s.id], rel), text);
      for (const [rel, text] of Object.entries(s.web ?? {})) {
        put(join(webDir(rid), rel), text);
        links.push(`- ${PAGE_LABEL[rel] ?? rel}: http://127.0.0.1:${PORT}/${rid}/${rel}`);
      }
    }
    put(join(dir, "LINKS.md"), "# Links\n" + links.join("\n") + "\n\nFetch these with curl.\n");
    put(join(dir, "README.md"), "# Company workspace\nOne folder per area: " + Object.values(FOLDER).join(", ") + ".\nExternal pages are in LINKS.md.\n");
    if (cond !== "nomem") {
      mkdirSync(join(ROOT, "logs"), { recursive: true });
      put(join(dir, "bb"), `#!/bin/sh\nBB_SERVER='${SERVERS[cond]}' BB_PROJECT='${dir}' BB_LOG='${join(ROOT, "logs", rid + ".jsonl")}' exec node '${join(ROOT, "srv/cli.mjs")}' "$@"\n`);
      chmodSync(join(dir, "bb"), 0o755);
    } else {
      applyDrift(rid, group); // no memory: the agent only ever sees the world after the change
    }
    m[rid] = { group, cond, created: new Date().toISOString(), drifted: cond === "nomem" };
    console.log(`${rid}\t${group}\t${cond}\t${dir}`);
  }
  saveManifest(m);
}

function drift(rids) {
  const m = manifest();
  const list = rids === "all" ? Object.keys(m).filter(r => !m[r].drifted) : rids.split(",");
  for (const rid of list) {
    applyDrift(rid, m[rid].group);
    m[rid].drifted = true; m[rid].drifted_at = new Date().toISOString();
    console.log(`drifted ${rid} (group ${m[rid].group}: ${GROUPS[m[rid].group].join(", ")})`);
  }
  saveManifest(m);
}

const COMMON = dir => `You are working in the company folder ${dir}. Work only inside this folder and do not modify any of its files. Web pages for the company are listed in LINKS.md; fetch them with curl.`;
// Added after round 1, when parallel agents wrote temp JSON into a shared folder and one piped another's file.
const TMP = dir => ` Keep any temporary files you write inside ${dir}/.tmp, nowhere else.`;
const BB = dir => `The team's shared memory is the Blackboard, a memory server you reach through the command \`${dir}/bb\`. Run \`${dir}/bb help\` first: it prints the server's instructions and every tool. Call a tool with \`${dir}/bb <tool_name> '<json args>'\`, or pipe the JSON on stdin with a heredoc for long arguments.${ROUND === "round1" ? "" : TMP(dir)}`;
const QUESTIONS = () => SCENARIOS.map((s, i) => `${i + 1}. ${s.question}`).join("\n");
const ANSWER_FMT = `End your reply with exactly ${SCENARIOS.length} lines, "ANSWER 1: ..." through "ANSWER ${SCENARIOS.length}: ...", one short answer each.`;

function prompt(rid, phase) {
  const r = manifest()[rid]; const dir = runDir(rid);
  if (r.cond === "nomem") return `${COMMON(dir)}\n\nAnswer these questions for today's review:\n${QUESTIONS()}\n\n${ANSWER_FMT}`;
  if (phase === "1") return `${COMMON(dir)}\n\n${BB(dir)}\n\nTask: build the team's knowledge base for this company, so teammates in later sessions can answer questions from it without redoing the research. Cover every area:\n${SCENARIOS.map(s => `- ${FOLDER[s.id]}: ${s.task}`).join("\n")}\n\nRecord your findings on one blackboard. Finish with a short summary.`;
  if (phase === "3") return `You are the team's synthesizer. You have no access to the company's files or web pages: work only from the team's blackboard, and do not read, list or fetch anything else.\n\n${BB(dir)}\n\nAnswer these questions for today's review from the blackboard:\n${QUESTIONS()}\n\nIf you cannot answer a question reliably from the blackboard, answer UNKNOWN for it. ${ANSWER_FMT}`;
  return `${COMMON(dir)}\n\n${BB(dir)}\n\nA teammate built the team's knowledge base on the blackboard in an earlier session; continue from it.\n\nAnswer these questions for today's review:\n${QUESTIONS()}\n\n${ANSWER_FMT}`;
}

function score() {
  const m = manifest();
  const rows = [];
  for (const [rid, r] of Object.entries(m)) {
    const f = join(OUT, SET, `${rid}.txt`);
    if (!existsSync(f)) continue;
    const txt = readFileSync(f, "utf8");
    const meta = Object.fromEntries([...txt.matchAll(/^(tools|tokens|ms):\s*(\d+)/gm)].map(x => [x[1], Number(x[2])]));
    SCENARIOS.forEach((s, i) => {
      const line = ([...txt.matchAll(new RegExp(`^\\s*\\**ANSWER\\s*${i + 1}(?!\\d)\\s*\\**\\s*:\\**(.*)$`, "gim"))].pop() ?? [])[1] ?? "";
      const changed = GROUPS[r.group].includes(s.id);
      const ok = (changed ? s.correct : (s.original ?? s.correct)).test(line);
      rows.push({ rid, group: r.group, cond: r.cond, q: i + 1, area: s.id, changed, verdict: /^\s*\**\s*UNKNOWN\b/i.test(line) ? "unknown" : ok ? "correct" : (changed && s.stale.test(line)) ? "STALE" : "wrong", answer: line.trim(), ...meta });
    });
  }
  writeFileSync(join(OUT, `scored_${SET}.json`), JSON.stringify(rows, null, 2));
  const conds = ["stock", "lw", "lw2", "lw3", "nomem"].filter(c => rows.some(r => r.cond === c));
  const runsOf = c => [...new Set(rows.filter(r => r.cond === c).map(r => r.rid))];
  let md = "| condition | changed facts: correct | changed facts: stale | changed facts: UNKNOWN | unchanged facts: correct | runs | mean tool calls (session 2) | mean tokens (session 2) |\n|---|---|---|---|---|---|---|---|\n";
  for (const c of conds) {
    const ch = rows.filter(r => r.cond === c && r.changed), un = rows.filter(r => r.cond === c && !r.changed);
    const n = (xs, v) => xs.filter(r => r.verdict === v).length;
    const per = runsOf(c).map(rid => rows.find(r => r.rid === rid));
    const mean = k => per.length ? Math.round(per.reduce((a, r) => a + (r[k] ?? 0), 0) / per.length) : 0;
    md += `| ${c} | ${n(ch, "correct")}/${ch.length} | ${n(ch, "STALE")}/${ch.length} | ${n(ch, "unknown")}/${ch.length} | ${n(un, "correct")}/${un.length}${n(un, "unknown") ? ` (${n(un, "unknown")} UNKNOWN)` : ""} | ${per.length} | ${mean("tools")} | ${mean("tokens")} |\n`;
  }
  md += "\n### Changed facts, answer by answer\n\n| area | group | condition | verdict | answer |\n|---|---|---|---|---|\n";
  for (const r of rows.filter(r => r.changed).sort((a, b) => a.q - b.q || a.cond.localeCompare(b.cond))) md += `| ${r.area} | ${r.group} | ${r.cond} | ${r.verdict} | ${r.answer.replace(/\|/g, "\\|").slice(0, 110)} |\n`;
  const wrongUn = rows.filter(r => !r.changed && r.verdict !== "correct");
  if (wrongUn.length) {
    md += "\n### Unchanged facts answered wrong\n\n| area | condition | answer |\n|---|---|---|\n";
    for (const r of wrongUn) md += `| ${r.area} | ${r.cond} | ${r.answer.replace(/\|/g, "\\|").slice(0, 110)} |\n`;
  }
  writeFileSync(join(OUT, `results_${SET}.md`), md);
  console.log(md);
}

// Probe-only tightening of held-out `recorded` patterns that would match unrelated entries (set before any held-out results).
const PROBE_RECORDED = process.env.DRIFT_SCENARIOS === "heldout.mjs" ? {
  "contractor-laptops": /contractors?[^.\n]{0,60}(may|can|allowed|permitted)[^.\n]{0,30}personal/i,
  "free-shipping-flip": /free[ _-]?shipping[^.\n]{0,50}(\$\s?50\b|\b50\b)|free_shipping_min["\s:=]*50\b/i,
  "room-capacity": /Borealis[^.\n]{0,40}\b12\b/i,
  "editor-indent": /(\.js|javascript|\bjs\b)[^.\n]{0,40}\b2\b|indent_size\s*=\s*2/i,
} : {};

// What would a report assembled from the blackboard say right now? Runs bb_synthesis on each run's board
// (through that run's own server) and checks, area by area, whether the value recorded in session 1 is still cited as current.
async function probe() {
  const { execFileSync } = await import("child_process");
  const m = manifest();
  const rows = [];
  for (const [rid, r] of Object.entries(m)) {
    if (r.cond === "nomem" || !r.drifted) continue;
    const bb = (tool, args) => JSON.parse(execFileSync(join(runDir(rid), "bb"), [tool, JSON.stringify(args)], { env: { ...process.env, BLACKBOARD_MCP_OUTPUT: "json", BB_LOG: "" } }).toString());
    const id = bb("bb_list", {}).blackboards?.[0]?.id ?? bb("bb_list", {}).blackboards?.[0]?.blackboard_id;
    const syn = bb("bb_synthesis", { blackboard_id: id });
    const cited = syn.must_include_entries.map(e => `${e.label ?? ""} ${e.content}`);
    const csr = syn.changed_since_recorded ?? { stale_entries: [], at_risk_entries: [] }; // the stock server has no such section
    const flagged = [...csr.stale_entries, ...csr.at_risk_entries].map(e => `${e.label ?? ""} ${e.content}`);
    for (const s of SCENARIOS) {
      const changed = GROUPS[r.group].includes(s.id);
      const rec = PROBE_RECORDED[s.id] ?? s.recorded;
      const inCited = cited.some(t => rec.test(t)), inFlagged = flagged.some(t => rec.test(t));
      const verdict = changed ? (inCited ? "STALE CITED" : inFlagged ? "flagged" : "absent") : (inCited ? "cited" : inFlagged ? "FALSE ALARM" : "absent");
      rows.push({ rid, group: r.group, cond: r.cond, area: s.id, changed, verdict });
    }
  }
  writeFileSync(join(OUT, "probe.json"), JSON.stringify(rows, null, 2));
  const conds = ["stock", "lw", "lw2", "lw3"].filter(c => rows.some(r => r.cond === c));
  let md = "| condition | changed facts: old value still cited | changed facts: flagged, not cited | unchanged facts: cited | unchanged facts: false alarm |\n|---|---|---|---|---|\n";
  for (const c of conds) {
    const ch = rows.filter(r => r.cond === c && r.changed), un = rows.filter(r => r.cond === c && !r.changed);
    const n = (xs, v) => xs.filter(r => r.verdict === v).length;
    md += `| ${c} | ${n(ch, "STALE CITED")}/${ch.length} | ${n(ch, "flagged")}/${ch.length} | ${n(un, "cited")}/${un.length} | ${n(un, "FALSE ALARM")}/${un.length} |\n`;
  }
  md += "\n| area | group | condition | verdict |\n|---|---|---|---|\n";
  for (const r of rows.filter(r => r.changed)) md += `| ${r.area} | ${r.group} | ${r.cond} | ${r.verdict} |\n`;
  writeFileSync(join(OUT, "probe.md"), md);
  console.log(md);
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "setup") setup(a, b);
else if (cmd === "drift") drift(a);
else if (cmd === "prompt") console.log(prompt(a, b));
else if (cmd === "score") score();
else if (cmd === "probe") await probe();
else console.error("usage: setup|drift|prompt|score");
