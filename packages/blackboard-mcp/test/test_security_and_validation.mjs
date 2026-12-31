import assert from "node:assert/strict";
import { stateDir } from "../dist/store.js";
import { addEntriesToBb } from "../dist/logic.js";

// 1. Path traversal containment in stateDir
for (const badId of ["", ".", "..", "../escape", "a/b", "a\\b"]) {
  assert.throws(() => stateDir(badId), /Invalid blackboard_id/, `Expected rejection for: ${badId}`);
}

const validDir = stateDir("safe-bb-123");
assert.ok(validDir.endsWith("/.blackboard/safe-bb-123") || validDir.endsWith("\\.blackboard\\safe-bb-123"));

// 2. Non-finite confidence handling (NaN / Infinity)
const bb = {
  id: "safe-bb-123",
  task: "test",
  iteration: 0,
  documents: [],
  entries: [],
  signals: [],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

const { newEntries } = addEntriesToBb(
  bb,
  [
    { type: "observation", content: "NaN confidence test", confidence: Number.NaN },
    { type: "analysis", content: "Infinity confidence test", confidence: Number.POSITIVE_INFINITY },
    { type: "analysis", content: "Clamped high test", confidence: 1.5 },
  ],
  "worker-1"
);

assert.equal(newEntries.length, 3);
assert.equal(newEntries[0].confidence, 0.7);
assert.equal(newEntries[1].confidence, 0.7);
assert.equal(newEntries[2].confidence, 1);

console.log("PASS: stateDir containment & finite confidence validation");
