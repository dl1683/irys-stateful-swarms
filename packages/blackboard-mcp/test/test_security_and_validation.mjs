import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { hostname, tmpdir } from "os";
import { join } from "path";
import { makeClient, record } from "./helpers.mjs";

export async function runSecurity(serverPath, label = "compiled server") {
  const project = mkdtempSync(join(tmpdir(), "bb-security-"));
  let client = await makeClient(serverPath, project);
  try {
    for (const id of ["../escape", "CON", "NUL", "bad.id", "com1"]) {
      const response = await client.call("bb_open", { id });
      assert.equal(response.payload.ok, false);
      assert(response.payload.error.code);
    }
    const missing = await client.call("bb_packet", { blackboard_id: "read-miss" });
    assert.equal(missing.payload.error.code, "not_found");
    assert(!existsSync(join(project, ".blackboard", "read-miss")));

    const outside = mkdtempSync(join(tmpdir(), "bb-outside-"));
    mkdirSync(join(project, ".blackboard"), { recursive: true });
    symlinkSync(outside, join(project, ".blackboard", "junction"), "junction");
    const junction = await client.call("bb_open", { id: "junction" });
    assert.equal(junction.payload.error.code, "path_escape");

    await client.ok("bb_open", { id: "recovery" });
    await record(client, "recovery", "before-crash");
    const boardDir = join(project, ".blackboard", "recovery");
    const events = join(boardDir, "events.jsonl");
    appendFileSync(events, '{"event_id":"partial"');
    await client.close();
    client = await makeClient(serverPath, project);
    const recovered = await client.ok("bb_packet", { blackboard_id: "recovery" });
    assert.equal(recovered.revision, 2);
    assert(!readFileSync(events, "utf8").includes("partial"));
    await record(client, "recovery", "after-crash");
    assert.equal((await client.ok("bb_packet", { blackboard_id: "recovery" })).revision, 3);

    const lock = join(boardDir, ".lock");
    writeFileSync(lock, JSON.stringify({ token: "stale", pid: 99999999 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await record(client, "recovery", "after-stale-lock");
    assert(!existsSync(lock));

    // Abandoned write-once reclaim slot (.lock.reclaim.<token>.0) advances monotonically to slot 1.
    writeFileSync(lock, JSON.stringify({ token: "stale2", pid: 99999999, created_at: old.toISOString() }));
    utimesSync(lock, old, old);
    const abandonedSlot = join(boardDir, ".lock.reclaim.stale2.0");
    writeFileSync(abandonedSlot, JSON.stringify({ pid: 99999999, hostname: hostname(), deadToken: "stale2", slotIndex: 0, createdAt: old.toISOString() }));
    utimesSync(abandonedSlot, old, old);
    await record(client, "recovery", "after-abandoned-reclaim-slot");
    assert(!existsSync(lock));

    // Withdrawing a claim, challenging it, then withdrawing the challenge must NEVER revive it.
    await client.ok("bb_open", { id: "withdraw-guard" });
    const c1 = await record(client, "withdraw-guard", "wg-c1", {
      type: "claim",
      content: "withdrawn claim stays withdrawn",
      target_ids: ["t1"],
      provenance: { source_id: "doc_w", verification_status: "verified" },
    });
    await record(client, "withdraw-guard", "wg-w1", {
      action: "withdraw",
      record_id: c1.record_id,
      content: "retracting claim",
    });
    const ch = await record(client, "withdraw-guard", "wg-ch1", {
      action: "challenge",
      record_id: c1.record_id,
      content: "late challenge",
    });
    await record(client, "withdraw-guard", "wg-wch1", {
      action: "withdraw",
      record_id: ch.record_id,
      content: "withdrawing late challenge",
    });
    const wgPacket = await client.ok("bb_packet", { blackboard_id: "withdraw-guard" });
    const wgClaim = wgPacket.snapshot.records.find(r => r.id === c1.record_id);
    assert.equal(wgClaim.status, "withdrawn");
    const wgCheck = await client.ok("bb_check", { blackboard_id: "withdraw-guard" });
    assert.equal(wgCheck.distinct_verified_source_count, 0);

    for (const schemaVersion of [1, 2]) {
      const id = `legacy-v${schemaVersion}`;
      mkdirSync(join(project, ".blackboard", id), { recursive: true });
      const entries = [
        {
          id: "r1", type: "claim", content: "old claim", status: "active",
          source: { document: "doc", evidence: "quote" },
          closure_basis: ["r2"], evidence_refs: ["evidence-one"],
          links: [{ target_id: "r2", kind: "supports" }],
        },
        {
          id: "r2", type: "observation", content: "old evidence", status: "active",
          source: { document: "doc", evidence: "evidence quote" },
          evidence_refs: ["evidence-two"], supports_entries: ["r1"],
        },
      ];
      const legacy = { schema_version: schemaVersion, id, task: "legacy", iteration: 99 };
      if (schemaVersion === 1) legacy.entries = entries;
      else legacy.records = entries;
      writeFileSync(join(project, ".blackboard", id, "state.json"), JSON.stringify(legacy));
      const migrated = await client.ok("bb_packet", { blackboard_id: id });
      assert.equal(migrated.snapshot.schema_version, 3);
      assert.equal(migrated.snapshot.next_record_num, 3);
      assert.equal(migrated.snapshot.records[0].provenance.verification_status, "unknown");
      assert.deepEqual(migrated.snapshot.records[0].closure_basis, ["r2"]);
      assert.deepEqual(migrated.snapshot.records[0].evidence_refs, ["evidence-one"]);
      assert.deepEqual(migrated.snapshot.records[0].links, [{ target_id: "r2", kind: "supports" }]);
      assert(migrated.snapshot.records[1].links.some(link => link.target_id === "r1" && link.kind === "supports"));
      const added = await record(client, id, `after-migration-v${schemaVersion}`, {
        closure_basis: ["r1"], evidence_refs: ["evidence-three"],
        links: [{ target_id: "r2", kind: "related" }],
      });
      assert.equal(added.record_id, "r3");
      assert.equal(added.revision, 2);
      const afterMigration = await client.ok("bb_packet", { blackboard_id: id });
      assert.equal(afterMigration.snapshot.next_record_num, 4);
      assert.deepEqual(afterMigration.snapshot.records[0].closure_basis, ["r2"]);
      assert.deepEqual(afterMigration.snapshot.records[0].evidence_refs, ["evidence-one"]);
      assert.deepEqual(afterMigration.snapshot.records[0].links, [{ target_id: "r2", kind: "supports" }]);
      assert.deepEqual(afterMigration.snapshot.records[2].evidence_refs, ["evidence-three"]);
      const dependencyPacket = await client.ok("bb_packet", { blackboard_id: id, record_ids: ["r3"] });
      assert.deepEqual(dependencyPacket.snapshot.records.map(item => item.id).sort(), ["r1", "r2", "r3"]);
    }

    await client.ok("bb_open", { id: "export-link" });
    const exportOutside = mkdtempSync(join(tmpdir(), "bb-export-outside-"));
    symlinkSync(exportOutside, join(project, ".blackboard", "export-link", "exports"), "junction");
    const exportRejected = await client.call("bb_export", { blackboard_id: "export-link" });
    assert.equal(exportRejected.payload.error.code, "path_escape");
    console.log(`${label} security: reserved IDs, read misses, junctions, stale locks, partial-line recovery, and v1/v2 migration dependencies passed`);
  } finally {
    await client.close();
  }
}
