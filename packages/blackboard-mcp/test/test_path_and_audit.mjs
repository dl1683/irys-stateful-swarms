// Regression checks for blackboard ID containment and fail-closed audit results.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "bb-input-guard-"));
const { stateDir, saveState, loadState } = await import(join(here, "..", "dist", "store.js") + "?guards");
const bad = ["../outside", "", "/tmp/outside", "a/b", "a\\b", ".", "..", "a\0b", "a b"];
for (const id of bad) {
  assert.throws(() => stateDir(id), /Invalid blackboard_id/);
  assert.throws(() => saveState({ id }), /Invalid blackboard_id/);
  assert.throws(() => loadState(id), /Invalid blackboard_id/);
}
assert.ok(stateDir("a-B_9").endsWith("/a-B_9"));

const proc = spawn(process.execPath, [join(here, "..", "dist", "index.js")], {
  env: { ...process.env, CLAUDE_PROJECT_DIR: dir, BLACKBOARD_MCP_OUTPUT: "json" }, stdio: ["pipe", "pipe", "pipe"],
});
let buffer = "", nextId = 2;
const waiting = new Map();
proc.stdout.on("data", chunk => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf("\n")) >= 0;) {
    const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  }
});
const send = (method, params) => new Promise(resolve => {
  const id = nextId++;
  waiting.set(id, resolve);
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});
const tool = async (name, args) => {
  const response = await send("tools/call", { name, arguments: args });
  if (response.result.isError) return { isError: true, error: response.result.content[0].text };
  return JSON.parse(response.result.content[0].text);
};
try {
  await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "guard-test", version: "1" } });
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const created = await tool("bb_create", { task: "Audit contract" });
  const id = created.blackboard_id;
  assert.equal((await tool("bb_audit", { blackboard_id: id, draft: "" })).pass, false, "empty board/draft cannot pass");
  assert.equal((await tool("bb_audit", { blackboard_id: id, draft: "Apparently complete" })).pass, false, "empty board cannot pass");
  assert.equal((await tool("bb_audit", { blackboard_id: id })).pass, false, "missing draft cannot pass");
  await tool("bb_add_entries", { blackboard_id: id, entries: [{ content: "Facility fee is $50,000", confidence: 0.95 }] });
  assert.equal((await tool("bb_audit", { blackboard_id: id, draft: "" })).pass, false, "empty draft cannot pass after entries");
  assert.equal((await tool("bb_audit", { blackboard_id: id, draft: "Facility fee is $50,000" })).pass, true);
  const outside = join(dir, "outside.html");
  const exported = await tool("bb_export", { blackboard_id: id, path: outside });
  assert.equal(existsSync(outside), false, "export must not write outside its board");
  assert.ok(exported.error || exported.isError || !exported.path, "outside export must be rejected");
  const escaped = await tool("bb_get_state", { blackboard_id: "../outside" });
  assert.equal(existsSync(join(dir, "outside", "state.json")), false);
  assert.ok(escaped.error || escaped.isError || !escaped.blackboard_id, "invalid ID must be rejected");
  console.log("PASS: invalid IDs contained; empty/missing audits block; export stays within board");
} finally {
  proc.kill();
  rmSync(dir, { recursive: true, force: true });
}
