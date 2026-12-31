import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { test } from "node:test";
import { compareNames, extractNames, resolveEntities, romanize } from "../dist/entity.js";
import { makeClient, record } from "./helpers.mjs";

const cases = {
  same_party_likely: [
    ["लक्ष्मी देवी", "Laxmi Devi"], ["लक्ष्मी देवी", "Lakshmi Devi"], ["অমিত শর্মা", "Amit Sharma"],
    ["అనిల్ కుమార్", "Anil Kumar"], ["ಸುನಿಲ್", "Sunil"], ["અમિત", "Amit"], ["Shri Kant", "Shrikant"],
    ["Smt. Sunita Rao", "Sunita Rao"], ["Aruna Nair", "Arunaa Nair"], ["Waman Joshi", "Vaman Joshi"],
  ],
  needs_proof: [
    ["R. Kumar", "Ramesh Kumar"], ["Ramesh Kumar Gupta", "Ramesh Gupta"], ["Sashi Rao", "Shashi Rao"], ["Gita Iyer", "Geetha Iyer"],
  ],
  keep_separate: [
    ["Amit Sharma", "Sumit Sharma"], ["R. Kumar", "S. Kumar"], ["Anil Mehta", "Sunil Mehta"],
    ["Rajesh Kumar", "Ramesh Kumar"], ["सुमित शर्मा", "Amit Sharma"],
  ],
  unrelated: [["Anita Sharma", "Vikram Sharma"], ["Laxmi Devi", "Imran Khan"], ["", "Amit"], ["Mr.", "Mrs."]],
};
for (const [relation, pairs] of Object.entries(cases)) {
  for (const [a, b] of pairs) {
    test(`${relation}: ${a} / ${b}`, () => {
      assert.equal(compareNames(a, b), relation);
      assert.equal(compareNames(b, a), relation);
    });
  }
}

const rec = (id, content, extra = {}) => ({ id, content, status: "active", anchors: [], target_ids: [], ...extra });

test("romanize drops the northern final vowel and leaves Latin alone", () => {
  assert.equal(romanize("कुमार"), "kumaar");
  assert.equal(romanize("Kumar"), "Kumar");
});
test("names come from labels, honorifics and tagged anchors", () => {
  const names = extractNames({ records: [rec("r1", "Name: Laxmi Devi\nSigned by Shri Amit Sharma."), rec("r2", "श्रीमती लक्ष्मी देवी"), rec("r3", "x", { anchors: ["party:Sunil_Mehta"] })] });
  assert.deepEqual(names.map(n => n.name).sort(), ["Amit Sharma", "Laxmi Devi", "Sunil Mehta", "लक्ष्मी देवी"].sort());
});
test("ordinary prose yields no names and withdrawn records are skipped", () => {
  assert.deepEqual(extractNames({ records: [rec("r1", "The Sale Deed was registered in Pune."), rec("r2", "Name: Ghost Person", { status: "withdrawn" })] }), []);
});
test("report cites record ids", async () => {
  const report = await resolveEntities({ records: [rec("r1", "Name: Laxmi Devi"), rec("r2", "नाम: लक्ष्मी देवी")] });
  assert.deepEqual(report.false_splits[0].record_ids, ["r1", "r2"]);
});
test("a model can only make a same answer more cautious", async () => {
  const board = { records: [] };
  const same = ["Aruna Nair", "Arunaa Nair"];
  assert.equal((await resolveEntities(board, same, async () => "DIFFERENT")).needs_proof.length, 1);
  assert.equal((await resolveEntities(board, ["Amit Sharma", "Sumit Sharma"], async () => "SAME")).false_merge_risks.length, 1);
  const failed = await resolveEntities(board, same, async () => { throw new Error("down"); });
  assert.equal(failed.false_splits.length, 1);
  assert.equal(failed.specialist_errors, 1);
});

for (const enabled of [false, true]) {
  test(`server ${enabled ? "lists the tool when opted in and leaves the board unchanged" : "keeps its six tools by default"}`, async () => {
    if (enabled) process.env.BLACKBOARD_ENTITY_RESOLUTION = "1";
    const client = await makeClient(join(process.cwd(), "dist", "index.js"), mkdtempSync(join(tmpdir(), "bb-ent-")));
    try {
      const tools = (await client.request("tools/list", {})).tools.map(t => t.name);
      assert.equal(tools.includes("entity_resolution"), enabled);
      assert.equal(tools.length, enabled ? 7 : 6);
      if (!enabled) return;
      await client.ok("bb_open", { id: "m", task: "t" });
      await record(client, "m", "k1", { content: "Name: Laxmi Devi" });
      const before = await client.ok("bb_packet", { blackboard_id: "m" });
      const report = await client.ok("entity_resolution", { blackboard_id: "m", names: ["Lakshmi Devi"] });
      assert.equal(report.false_splits.length, 1);
      assert.equal((await client.ok("bb_packet", { blackboard_id: "m" })).packet_id, before.packet_id);
    } finally { await client.close(); delete process.env.BLACKBOARD_ENTITY_RESOLUTION; }
  });
}
