import { join } from "path";
import { runContracts, runGrounding, runWorkflow } from "./test_workflow.mjs";
import { runQuotes } from "./test_quotes.mjs";
import { runSecurity } from "./test_security_and_validation.mjs";

const root = process.cwd();
await runWorkflow(join(root, "dist", "index.js"), "compiled server", 150);
await runWorkflow(join(root, "claude-plugin", "server", "index.mjs"), "bundled plugin", 150);
await runContracts(join(root, "dist", "index.js"), "compiled server");
await runContracts(join(root, "claude-plugin", "server", "index.mjs"), "bundled plugin");
await runGrounding(join(root, "dist", "index.js"), "compiled server");
await runGrounding(join(root, "claude-plugin", "server", "index.mjs"), "bundled plugin");
await runSecurity(join(root, "dist", "index.js"), "compiled server");
await runSecurity(join(root, "claude-plugin", "server", "index.mjs"), "bundled plugin");
await runQuotes(join(root, "dist", "index.js"), "compiled server");
await runQuotes(join(root, "claude-plugin", "server", "index.mjs"), "bundled plugin");
console.log("All Blackboard MCP tests passed on compiled and bundled distributions");
