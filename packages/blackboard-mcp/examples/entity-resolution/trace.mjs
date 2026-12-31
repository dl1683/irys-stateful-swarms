// Reproducible before/after trace over four synthetic documents. Run after `npm run build`:
//   node examples/entity-resolution/trace.mjs
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { makeClient, record } from "../../test/helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "..", "..", "dist", "index.js");

async function run(enabled) {
  if (enabled) process.env.BLACKBOARD_ENTITY_RESOLUTION = "1";
  else delete process.env.BLACKBOARD_ENTITY_RESOLUTION;
  const client = await makeClient(server, mkdtempSync(join(tmpdir(), "bb-entity-")));
  try {
    await client.ok("bb_open", { id: "matter", task: "Who are the parties?" });
    for (const file of readdirSync(here).filter(f => f.endsWith(".txt")).sort()) {
      await record(client, "matter", file.slice(0, 1), { type: "claim", content: readFileSync(join(here, file), "utf8") });
    }
    const tools = (await client.request("tools/list", {})).tools.map(t => t.name);
    if (!tools.includes("entity_resolution")) return { tool_available: false, name_warnings: "none: the board stores names as free text and does not compare them" };
    const { names, false_splits, needs_proof, false_merge_risks } = await client.ok("entity_resolution", { blackboard_id: "matter" });
    return { tool_available: true, names: names.map(n => n.name), false_splits, needs_proof, false_merge_risks };
  } finally { await client.close(); }
}

const trace = { before: await run(false), after: await run(true) };
writeFileSync(join(here, "trace.json"), JSON.stringify(trace, null, 1) + "\n");
console.log(JSON.stringify(trace));
