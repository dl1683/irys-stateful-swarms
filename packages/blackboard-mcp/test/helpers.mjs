import { spawn } from "child_process";
import assert from "node:assert/strict";

export class McpClient {
  constructor(serverPath, projectDir, env = {}) {
    this.serverPath = serverPath;
    this.projectDir = projectDir;
    this.env = env;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
  }

  async start() {
    this.child = spawn(process.execPath, [this.serverPath], {
      env: { ...process.env, BLACKBOARD_PROJECT_DIR: this.projectDir, BLACKBOARD_STORAGE_DIR: "", BLACKBOARD_CORPUS_DIR: "", ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", chunk => {
      this.buffer += chunk.toString();
      while (this.buffer.includes("\n")) {
        const index = this.buffer.indexOf("\n");
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
          else pending.resolve(message.result);
        }
      }
    });
    this.child.stderr.on("data", () => {});
    const initialized = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "blackboard-test", version: "1.0.0" },
    });
    this.serverInfo = initialized.serverInfo;
    this.notify("notifications/initialized", {});
    return this;
  }

  request(method, params, timeout = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out: ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async call(name, args) {
    const result = await this.request("tools/call", { name, arguments: args });
    const text = result.content?.[0]?.text;
    const payload = text ? JSON.parse(text) : result;
    return { result, payload };
  }

  async ok(name, args) {
    const response = await this.call(name, args);
    assert.equal(response.payload.ok, true, JSON.stringify(response.payload));
    return response.payload;
  }

  async close() {
    if (!this.child || this.child.killed) return;
    const exited = new Promise(resolve => this.child.once("exit", resolve));
    this.child.kill();
    await exited;
  }
}

export async function makeClient(serverPath, projectDir, env) {
  return new McpClient(serverPath, projectDir, env).start();
}

export async function record(client, board, key, fields = {}) {
  return client.ok("bb_record", {
    blackboard_id: board,
    idempotency_key: key,
    action: "create",
    type: "observation",
    content: key,
    ...fields,
  });
}
