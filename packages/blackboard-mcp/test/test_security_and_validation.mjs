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

    // Types added after v2 keep the mapping legacy snapshots were originally migrated under.
    for (const schemaVersion of [1, 2]) {
      const id = `legacy-types-v${schemaVersion}`;
      mkdirSync(join(project, ".blackboard", id), { recursive: true });
      writeFileSync(join(project, ".blackboard", id, "state.json"), JSON.stringify({
        schema_version: schemaVersion, id, task: "legacy types", tags: ["old"],
        [schemaVersion === 1 ? "entries" : "records"]: ["question", "handoff", "observation", "decision"]
          .map((type, index) => ({ id: `r${index + 1}`, type, content: type, standing: "hypothesis" })),
      }));
      const migrated = (await client.ok("bb_packet", { blackboard_id: id })).snapshot;
      assert.deepEqual(migrated.records.map(item => item.type), ["claim", "claim", "observation", "decision"]);
      assert(!("tags" in migrated));
      assert(migrated.records.every(item => !("standing" in item)));
      const check = await client.ok("bb_check", { blackboard_id: id });
      assert.deepEqual([check.open_questions, check.handoffs], [[], []]);
    }

    // Escaping covers every newly rendered field, including tags and outstanding-work IDs.
    const xss = "<img src=x onerror=alert(1)>";
    await client.ok("bb_open", { id: "escape", tags: [xss, "</script><b>"] });
    await record(client, "escape", "escape-handoff", { type: "handoff", content: xss, standing: "derived" });
    await record(client, "escape", "escape-question", { type: "question", content: xss, standing: "hypothesis" });
    const rejected = await client.call("bb_record", {
      blackboard_id: "escape", idempotency_key: "bad-standing", content: "x", standing: xss,
    }).catch(() => null);
    assert.notEqual(rejected?.payload.ok, true);
    const escapedHtml = readFileSync((await client.ok("bb_export", { blackboard_id: "escape" })).html_path, "utf8");
    assert(!escapedHtml.includes("<img") && !escapedHtml.includes("</script><b>"));
    assert(escapedHtml.includes('<span class="badge">&lt;img src=x onerror=alert(1)&gt;</span>'));
    assert(escapedHtml.includes('<span class="badge">derived</span>'));
    assert(escapedHtml.includes("<dt>Handoffs (1)</dt><dd>r1</dd>"));
    assert(escapedHtml.includes("<dt>Open questions (1)</dt><dd>r2</dd>"));
    mkdirSync(join(project, ".blackboard", "escape-ids"), { recursive: true });
    writeFileSync(join(project, ".blackboard", "escape-ids", "state.json"), JSON.stringify({
      schema_version: 2, id: "escape-ids", records: [{ id: xss, type: "challenge", content: "legacy ID" }],
    }));
    const idHtml = readFileSync((await client.ok("bb_export", { blackboard_id: "escape-ids" })).html_path, "utf8");
    assert(!idHtml.includes("<img"));
    assert(idHtml.includes("<dt>Unresolved challenges (1)</dt><dd>&lt;img"));

    await client.ok("bb_open", { id: "export-link" });
    const exportOutside = mkdtempSync(join(tmpdir(), "bb-export-outside-"));
    symlinkSync(exportOutside, join(project, ".blackboard", "export-link", "exports"), "junction");
    const exportRejected = await client.call("bb_export", { blackboard_id: "export-link" });
    assert.equal(exportRejected.payload.error.code, "path_escape");
    console.log(`${label} security: reserved IDs, read misses, junctions, stale locks, partial-line recovery, v1/v2 migration dependencies, frozen legacy types, and HTML escaping passed`);
  } finally {
    await client.close();
  }
}
