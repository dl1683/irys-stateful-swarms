// Kill lock holders mid-transaction while independent writers contend for the same board.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const storeFile = join(here, "..", "dist", "store.js");
const boardId = "shared";
const project = process.env.CLAUDE_PROJECT_DIR;

if (process.argv[2] === "worker") {
  const { withLock, loadState, saveState } = await import(storeFile);
  const [name, count, holdMs] = process.argv.slice(3);
  for (let i = 0; i < Number(count); i++) {
    await withLock(async () => {
      appendFileSync(join(project, "trace"), `enter ${process.pid} ${name}:${i}\n`);
      if (Number(holdMs)) await new Promise(resolve => setTimeout(resolve, Number(holdMs)));
      const bb = loadState(boardId);
      bb.entries.push({ id: `${name}:${i}` });
      saveState(bb);
      appendFileSync(join(project, "trace"), `exit ${process.pid} ${name}:${i}\n`);
    });
    process.send?.({ committed: `${name}:${i}` });
  }
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "blackboard-lock-adversarial-"));
mkdirSync(join(dir, ".blackboard", boardId), { recursive: true });
writeFileSync(join(dir, ".blackboard", boardId, "state.json"), JSON.stringify({ id: boardId, task: "stress", iteration: 0, entries: [], signals: [], documents: [], metadata: {}, created_at: "", updated_at: "" }));
const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
const started = [];
const children = [];
const acknowledgements = [];
const launch = (name, count, holdMs = 0) => {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "worker", name, String(count), String(holdMs)], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let stderr = "";
  child.stderr.on("data", chunk => stderr += chunk);
  child.on("message", message => acknowledgements.push(message.committed));
  const done = new Promise((resolve, reject) => child.once("exit", (code, signal) => code === 0 || signal === "SIGKILL" ? resolve({ code, signal }) : reject(new Error(`${name} failed: ${code} ${stderr}`))));
  started.push(done);
  children.push(child);
  return child;
};

try {
  // Repeated deterministic crashes guarantee dead-holder reclamation; competing writers add contention.
  for (let i = 0; i < 8; i++) {
    const doomed = launch(`doomed${i}`, 1, 300);
    const doomedDone = started.at(-1);
    const deadline = Date.now() + 5000;
    while (!readFileSync(join(dir, "trace"), { encoding: "utf8", flag: "a+" }).includes(`enter ${doomed.pid} `)) {
      if (Date.now() > deadline) throw new Error("holder failed to enter critical section");
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    launch(`writer${i}`, 15);
    await new Promise(resolve => setTimeout(resolve, Math.random() * 10));
    if (!doomed.kill("SIGKILL")) throw new Error(`holder ${doomed.pid} exited before SIGKILL`);
    await doomedDone; // wait until killed holder is gone before another can enter
  }
  await Promise.all(started);
  const trace = readFileSync(join(dir, "trace"), "utf8").trim().split("\n");
  let active = null;
  const exited = new Set();
  const killed = new Set(children.filter(c => c.signalCode === "SIGKILL").map(c => String(c.pid)));
  for (const line of trace) {
    const [action, pid, id] = line.split(" ");
    if (action === "enter") {
      if (active && killed.has(active.pid)) active = null; // the dead holder cannot overlap a new entrant
      assert.equal(active, null, `overlapping critical sections: ${active?.pid} and ${line}`);
      active = { pid, id };
    } else {
      assert.deepEqual(active, { pid, id }, `unmatched exit: ${line}`);
      active = null;
      exited.add(id);
    }
  }
  assert.ok(!active || killed.has(active.pid), "last holder did not exit or die");
  assert.equal(killed.size, 8);
  const bb = JSON.parse(readFileSync(join(dir, ".blackboard", boardId, "state.json"), "utf8"));
  const ids = bb.entries.map(e => e.id);
  assert.equal(acknowledgements.length, 120);
  assert.equal(ids.length, 120, "all completed writes must remain persisted");
  assert.equal(new Set(ids).size, ids.length, "no duplicate write IDs");
  assert.deepEqual(new Set(ids), new Set(acknowledgements), "persisted writes match acknowledgements");
  assert.equal(exited.size, 120);
  console.log(`PASS: 8 killed holders, 8 competing writers × 15 writes; ${ids.length}/${acknowledgements.length} acknowledged writes preserved, no overlaps`);
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await Promise.allSettled(started);
  rmSync(dir, { recursive: true, force: true });
}
