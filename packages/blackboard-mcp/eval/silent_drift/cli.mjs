#!/usr/bin/env node
// Command-line bridge to a Blackboard MCP server, so a sub-agent can use it via Bash.
// Same server, same tools, same instructions: only the transport differs.
//   bb help                      → server instructions + tool list
//   bb <tool> '<json>'           → call a tool (or pipe the JSON on stdin)
// Env: BB_SERVER (path to dist/index.js), BB_PROJECT (project dir), BB_LOG (jsonl call log)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { appendFileSync, readFileSync } from "fs";

const [, , tool, argJson] = process.argv;
const server = process.env.BB_SERVER;
const project = process.env.BB_PROJECT || process.cwd();

async function readStdin() {
  if (process.stdin.isTTY) return "";
  return await new Promise(res => { let d = ""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => res(d)); });
}

const transport = new StdioClientTransport({
  command: process.execPath, args: [server],
  env: { ...process.env, CLAUDE_PROJECT_DIR: project },
  stderr: "ignore",
});
const client = new Client({ name: "bb-cli", version: "1.0.0" });
await client.connect(transport);

try {
  if (!tool || tool === "help" || tool === "--help") {
    const instr = client.getInstructions?.() ?? "";
    const { tools } = await client.listTools();
    let out = `${instr}\n\nTOOLS (call as: bb <tool> '<json args>')\n`;
    for (const t of tools) {
      out += `\n## ${t.name}\n${t.description}\n`;
      const props = t.inputSchema?.properties ?? {};
      const req = new Set(t.inputSchema?.required ?? []);
      for (const [k, v] of Object.entries(props)) out += `  - ${k}${req.has(k) ? "" : "?"}: ${JSON.stringify(v)}\n`;
    }
    process.stdout.write(out);
  } else {
    let raw = argJson ?? (await readStdin());
    raw = raw.trim() || "{}";
    let args;
    try { args = JSON.parse(raw); } catch (e) { console.error(`Arguments must be JSON: ${e.message}`); process.exit(2); }
    const t0 = Date.now();
    const res = await client.callTool({ name: tool, arguments: args });
    const text = (res.content ?? []).map(c => c.text ?? "").join("\n");
    if (process.env.BB_LOG) appendFileSync(process.env.BB_LOG, JSON.stringify({ t: new Date().toISOString(), ms: Date.now() - t0, tool, args, out: text.slice(0, 4000) }) + "\n");
    process.stdout.write(text + "\n");
  }
} finally {
  await client.close();
}
