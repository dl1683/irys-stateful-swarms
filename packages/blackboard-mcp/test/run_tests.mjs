import { join } from "path";
import { runWorkflow } from "./test_workflow.mjs";
import { runSecurity } from "./test_security_and_validation.mjs";

const root = process.cwd();
await runWorkflow(join(root, "dist", "index.js"), "compiled server", 150);
await runWorkflow(join(root, "claude-plugin", "server", "index.mjs"), "bundled plugin", 150);
await runSecurity(join(root, "dist", "index.js"), "compiled server");
await runSecurity(join(root, "claude-plugin", "server", "index.mjs"), "bundled plugin");
await import("./test_entity.mjs");
console.log("All Blackboard MCP tests passed on compiled and bundled distributions");
