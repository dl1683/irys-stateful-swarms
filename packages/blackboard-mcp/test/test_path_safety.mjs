import { spawn } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { resolveContainedPath, resolveAllowedInputDir } from "../dist/pathSafety.js";
import { loadTimelineDirectory } from "../dist/timeline.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");
const SERVER_PATH = join(__dirname, "..", "dist", "index.js");

let pass = 0;
let fail = 0;
let skipped = 0;

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  PASS: ${label}`);
    pass++;
  } else {
    console.log(`  FAIL: ${label}${detail ? ` — ${detail}` : ""}`);
    fail++;
  }
}

function expectThrows(label, fn) {
  try {
    const val = fn();
    console.log(`  FAIL: ${label} — expected throw, got ${JSON.stringify(val)}`);
    fail++;
  } catch {
    console.log(`  PASS: ${label}`);
    pass++;
  }
}

async function runMcp(projectDir, calls) {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn("node", [SERVER_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectDir,
        BLACKBOARD_MCP_OUTPUT: "json",
      },
    });
    let stdout = "";
    let stderr = "";
    const responses = new Map();

    const finish = () => {
      clearTimeout(timer);
      proc.kill();
      resolvePromise(responses);
    };

    const targetIds = calls.filter(c => c.id !== undefined).map(c => c.id);
    const timer = setTimeout(() => finish(), 10000);

    proc.stdout.on("data", chunk => {
      stdout += chunk.toString();
      const lines = stdout.split("\n");
      stdout = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) responses.set(msg.id, msg);
        } catch {
          // ignore non-JSON
        }
      }
      if (targetIds.every(id => responses.has(id))) {
        finish();
      }
    });
    proc.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });
    proc.on("error", rejectPromise);

    for (const msg of calls) {
      proc.stdin.write(JSON.stringify(msg) + "\n");
    }
    proc.stdin.end();
  });
}

function parseTool(responses, id) {
  const resp = responses.get(id);
  const text = resp?.result?.content?.[0]?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function tryCreateSymlink(target, linkPath, type) {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    const code = err?.code || "";
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw err;
  }
}

async function main() {
  console.log("=== Path Safety & Containment Tests (bb_export_timeline / bb_export_briefing) ===\n");

  const sandbox = mkdtempSync(join(tmpdir(), "bb-path-safety-"));
  try {
    const projectDir = join(sandbox, "project");
    const outsideDir = join(sandbox, "outside");
    const exportBase = join(projectDir, ".blackboard", "exports");
    const siblingDir = join(projectDir, ".blackboard", "exports-evil");
    const allowedSnapDir = join(projectDir, "snaps");
    const outsideSnapDir = join(outsideDir, "snaps");

    mkdirSync(exportBase, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(allowedSnapDir, { recursive: true });
    mkdirSync(outsideSnapDir, { recursive: true });

    const sampleSnap = readFileSync(
      join(REPO_ROOT, "examples", "extract-lien-and-debt-information", "swarm", "blackboard_iter_12_final.json"),
      "utf8",
    );
    writeFileSync(join(allowedSnapDir, "blackboard_iter_0_final.json"), sampleSnap, "utf8");
    writeFileSync(join(outsideSnapDir, "blackboard_iter_0_final.json"), sampleSnap, "utf8");

    // 1. Unit tests for resolveContainedPath & resolveAllowedInputDir
    console.log("Unit tests:");
    expectThrows("rejects ../ traversal", () =>
      resolveContainedPath(exportBase, "../evil.html", { allowedExts: [".html"] }),
    );
    expectThrows("rejects absolute path outside baseDir", () =>
      resolveContainedPath(exportBase, join(outsideDir, "abs.html"), { allowedExts: [".html"] }),
    );
    expectThrows("rejects sibling prefix bypass (exports-evil/)", () =>
      resolveContainedPath(exportBase, join(siblingDir, "x.html"), { allowedExts: [".html"] }),
    );
    expectThrows("rejects non-.html extension", () =>
      resolveContainedPath(exportBase, "report.txt", { allowedExts: [".html"] }),
    );
    expectThrows("rejects empty path", () =>
      resolveContainedPath(exportBase, "", { allowedExts: [".html"] }),
    );
    expectThrows("rejects null byte path", () =>
      resolveContainedPath(exportBase, "ok.html\0.txt", { allowedExts: [".html"] }),
    );
    expectThrows("rejects baseDir itself ('.')", () =>
      resolveContainedPath(exportBase, ".", { allowedExts: [".html"] }),
    );

    const dotDotName = resolveContainedPath(exportBase, "..notes.html", { allowedExts: [".html"] });
    check("allows valid filename starting with '..' (..notes.html)", dotDotName === join(exportBase, "..notes.html"));

    const subFile = resolveContainedPath(exportBase, "nested/report.html", { allowedExts: [".html"] });
    check("allows valid relative subfolder path", subFile === join(exportBase, "nested", "report.html"));

    const validInput = resolveAllowedInputDir(allowedSnapDir, [projectDir]);
    check("allows input dir inside allowedRoot", validInput === allowedSnapDir);

    const examplesSwarm = join(REPO_ROOT, "examples", "compare-credit-agreement-to-commitment-letter", "swarm");
    const validExamples = resolveAllowedInputDir(examplesSwarm, [join(REPO_ROOT, "examples")]);
    check("allows repo examples/*/swarm/ dir", validExamples === resolve(examplesSwarm));

    expectThrows("rejects input dir outside allowedRoots", () =>
      resolveAllowedInputDir(outsideSnapDir, [projectDir, join(REPO_ROOT, "examples")]),
    );

    // Optional symlink tests (guarded cleanly on Windows if privilege unavailable)
    const dirLink = join(exportBase, "link-out");
    const symOk = tryCreateSymlink(outsideDir, dirLink, process.platform === "win32" ? "junction" : "dir");
    if (symOk) {
      expectThrows("rejects symlink/junction directory escape", () =>
        resolveContainedPath(exportBase, "link-out/escape.html", { allowedExts: [".html"] }),
      );
    } else {
      console.log("  SKIP: symlink/junction directory escape (OS denied symlink privilege)");
      skipped++;
    }

    const snapLinkPath = join(allowedSnapDir, "blackboard_iter_99_final.json");
    const fileSymOk = tryCreateSymlink(join(outsideSnapDir, "blackboard_iter_0_final.json"), snapLinkPath, "file");
    if (fileSymOk) {
      expectThrows("loadTimelineDirectory rejects symlinked snapshot file", () =>
        loadTimelineDirectory(allowedSnapDir, "symlink-test"),
      );
      rmSync(snapLinkPath, { force: true });
    } else {
      console.log("  SKIP: loadTimelineDirectory symlinked snapshot (OS denied symlink privilege)");
      skipped++;
    }

    // 2. End-to-end MCP stdio tests for bb_export_timeline and bb_export_briefing
    console.log("\nMCP tool tests:");
    const setup = await runMcp(projectDir, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0.1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bb_create", arguments: { task: "Path safety verification" } } },
    ]);
    const bbId = parseTool(setup, 2)?.blackboard_id;
    check("bb_create succeeds in temp project", !!bbId);

    const siblingTarget = join(projectDir, ".blackboard", bbId, "exports-evil", "x.md");
    mkdirSync(dirname(siblingTarget), { recursive: true });

    const calls = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0.1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },

      // bb_export_timeline attacks
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: allowedSnapDir, path: "../escape.html" } } },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: allowedSnapDir, path: join(outsideDir, "abs.html") } } },
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: allowedSnapDir, path: join(siblingDir, "x.html") } } },
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: allowedSnapDir, path: "evil.txt" } } },
      { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: outsideSnapDir } } },
      { jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: allowedSnapDir, blackboard_id: "../evil" } } },

      // bb_export_timeline valid calls
      { jsonrpc: "2.0", id: 16, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: allowedSnapDir } } },
      { jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: allowedSnapDir, path: "..notes.html" } } },
      { jsonrpc: "2.0", id: 18, method: "tools/call", params: { name: "bb_export_timeline", arguments: { iterations_dir: examplesSwarm, path: "sub/credit.html" } } },

      // bb_export_briefing attacks
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "both", path: "../escape" } } },
      { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "md", path: join(outsideDir, "abs.md") } } },
      { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "md", path: siblingTarget } } },
      { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "both", path: "payload.exe" } } },
      { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "md", path: ".." } } },

      // bb_export_briefing valid calls
      { jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "both" } } },
      { jsonrpc: "2.0", id: 26, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "both", path: "summary" } } },
      { jsonrpc: "2.0", id: 27, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "md", path: "sub/brief.md" } } },
      { jsonrpc: "2.0", id: 28, method: "tools/call", params: { name: "bb_export_briefing", arguments: { blackboard_id: bbId, format: "docx", path: "sub/brief.docx" } } },
    ];

    const res = await runMcp(projectDir, calls);

    // Verify rejected timeline calls
    check("timeline rejects ../escape.html", !!parseTool(res, 10)?.error && !existsSync(join(projectDir, ".blackboard", "escape.html")));
    check("timeline rejects absolute outside path", !!parseTool(res, 11)?.error && !existsSync(join(outsideDir, "abs.html")));
    check("timeline rejects sibling prefix bypass", !!parseTool(res, 12)?.error && !existsSync(join(siblingDir, "x.html")));
    check("timeline rejects non-.html (.txt)", !!parseTool(res, 13)?.error && !existsSync(join(exportBase, "evil.txt")));
    check("timeline rejects outside iterations_dir", !!parseTool(res, 14)?.error);
    check("timeline rejects traversal blackboard_id", !!parseTool(res, 15)?.error);

    // Verify valid timeline calls
    const tDefault = parseTool(res, 16);
    check("timeline default path writes inside exports/", !tDefault?.error && !!tDefault?.path && existsSync(tDefault.path) && tDefault.path.startsWith(exportBase));
    const tDotDot = parseTool(res, 17);
    check("timeline allows ..notes.html inside exports/", !tDotDot?.error && existsSync(join(exportBase, "..notes.html")));
    const tEx = parseTool(res, 18);
    check("timeline reads examples/*/swarm/ and writes sub/credit.html", !tEx?.error && tEx?.iterations === 13 && existsSync(join(exportBase, "sub", "credit.html")));

    // Verify rejected briefing calls
    const bbExports = join(projectDir, ".blackboard", bbId, "exports");
    check("briefing rejects ../escape", !!parseTool(res, 20)?.error && !existsSync(join(projectDir, ".blackboard", bbId, "escape.md")));
    check("briefing rejects absolute outside path", !!parseTool(res, 21)?.error && !existsSync(join(outsideDir, "abs.md")));
    check("briefing rejects sibling prefix bypass", !!parseTool(res, 22)?.error && !existsSync(siblingTarget));
    check("briefing rejects .exe without writing .exe or .exe.md", !!parseTool(res, 23)?.error && !existsSync(join(bbExports, "payload.exe")) && !existsSync(join(bbExports, "payload.exe.md")));
    check("briefing rejects '..' prefix", !!parseTool(res, 24)?.error);

    // Verify valid briefing calls
    const bDefault = parseTool(res, 25);
    check("briefing default path writes .md and .docx inside exports/", !bDefault?.error && existsSync(bDefault.md_path) && existsSync(bDefault.docx_path) && bDefault.md_path.startsWith(bbExports));
    const bBare = parseTool(res, 26);
    check("briefing allows bare basename 'summary' for both", !bBare?.error && existsSync(join(bbExports, "summary.md")) && existsSync(join(bbExports, "summary.docx")));
    const bSubMd = parseTool(res, 27);
    check("briefing allows sub/brief.md", !bSubMd?.error && existsSync(join(bbExports, "sub", "brief.md")));
    const bSubDocx = parseTool(res, 28);
    check("briefing allows sub/brief.docx", !bSubDocx?.error && existsSync(join(bbExports, "sub", "brief.docx")));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }

  console.log(`\n=== Results: ${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped` : ""} ===`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
