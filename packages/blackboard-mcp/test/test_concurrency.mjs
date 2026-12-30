// Two agents (separate server processes) writing to one blackboard at once.
// Before the lock fix this lost ~50% of writes and crashed on a shared state.tmp.
import { spawn } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const N = 40;

if (process.argv[2] === "worker") {
  const [, , , name] = process.argv;
  const store = await import(join(DIST, "store.js"));
  const logic = await import(join(DIST, "logic.js"));
  for (let i = 0; i < N; i++) {
    await store.withLock(() => {
      const bb = store.loadState("shared");
      logic.addEntriesToBb(bb, [{ content: `${name} finding ${i}` }], name);
      store.saveState(bb);
    });
    await new Promise(r => setTimeout(r, Math.random() * 5));
  }
  process.exit(0);
}

const proj = mkdtempSync(join(tmpdir(), "bb-concurrency-"));
mkdirSync(join(proj, ".blackboard", "shared"), { recursive: true });
writeFileSync(join(proj, ".blackboard", "shared", "state.json"), JSON.stringify({
  id: "shared", task: "t", iteration: 0, entries: [], signals: [], documents: [], metadata: {}, created_at: "", updated_at: "",
}));
const run = name => new Promise(r =>
  spawn("node", [fileURLToPath(import.meta.url), "worker", name], { env: { ...process.env, CLAUDE_PROJECT_DIR: proj }, stdio: "inherit" }).on("exit", r));
const codes = await Promise.all([run("claude"), run("codex")]);
const bb = JSON.parse(readFileSync(join(proj, ".blackboard", "shared", "state.json"), "utf-8"));
const ids = bb.entries.map(e => e.id);
rmSync(proj, { recursive: true, force: true });
const ok = codes.every(c => c === 0) && bb.entries.length === 2 * N && new Set(ids).size === ids.length;
console.log(`${ok ? "PASS" : "FAIL"}: concurrent writers kept ${bb.entries.length}/${2 * N} entries, ${ids.length - new Set(ids).size} duplicate ids`);
process.exit(ok ? 0 : 1);
