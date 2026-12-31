import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "fs";
import { hostname, tmpdir } from "os";
import { join } from "path";
import { makeClient, record } from "./helpers.mjs";

export async function runWorkflow(serverPath, label, concurrentWrites = 150) {
  const project = mkdtempSync(join(tmpdir(), "bb-workflow-"));
  const clients = [];
  try {
    const client = await makeClient(serverPath, project);
    clients.push(client);
    const tools = await client.request("tools/list", {});
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [
      "bb_check", "bb_export", "bb_links", "bb_open", "bb_packet", "bb_record",
    ]);

    const opened = await client.ok("bb_open", {
      id: "workflow", task: "workflow", constraints: ["constraint text"],
      atlas: { corpus_dir: "corpus", gen_cursor: "1" },
    });
    assert.equal(opened.revision, 1);
    const reopened = await client.ok("bb_open", { id: "workflow", task: "replacement", constraints: [] });
    assert.equal(reopened.created, false);
    assert.equal(reopened.revision, 1);
    assert.deepEqual(reopened.constraints, ["constraint text"]);

    const first = await record(client, "workflow", "claim-a", {
      type: "claim", target_ids: ["alpha"], anchors: ["shared-anchor"],
      provenance: { source_id: "source-a", quote: "quote a", verification_status: "verified" },
      constraint_ids: ["constraint_1"],
    });
    const second = await record(client, "workflow", "claim-b", {
      type: "claim", target_ids: ["beta"], anchors: ["shared-anchor"],
      provenance: { source_id: "source-b", quote: "quote b", verification_status: "verified" },
    });
    const unknown = await record(client, "workflow", "claim-unknown", {
      type: "claim", target_ids: ["gamma"],
      provenance: { source_id: "source-c", quote: "unverified quote" },
    });
    const check = await client.ok("bb_check", {
      blackboard_id: "workflow", atlas: { corpus_dir: "corpus", gen_cursor: "2" },
    });
    assert.equal(check.distinct_verified_source_count, 2);
    assert.equal(check.evidence.find(item => item.record_id === unknown.record_id).grounding, "unknown");
    assert.equal(check.target_support.find(item => item.target_id === "alpha").support_status, "verified");
    assert.equal(check.atlas.cursor_matches, false);
    assert.deepEqual(check.constraints[0].record_ids, [first.record_id]);
    const links = await client.ok("bb_links", { blackboard_id: "workflow" });
    assert.equal(links.unlinked_shared_anchor_pairs.length, 1);

    const decision = await record(client, "workflow", "decision", {
      type: "decision", content: "decision", closure_basis: [first.record_id],
    });
    const withdrawn = await client.ok("bb_record", {
      blackboard_id: "workflow", idempotency_key: "withdraw-basis",
      action: "withdraw", record_id: first.record_id,
    });
    assert.deepEqual(withdrawn.reopened_decisions, [decision.record_id]);
    const afterWithdraw = await client.ok("bb_links", { blackboard_id: "workflow" });
    assert.deepEqual(afterWithdraw.reopened_decisions, [decision.record_id]);
    const packet = await client.ok("bb_packet", { blackboard_id: "workflow", record_ids: [decision.record_id] });
    assert(packet.snapshot.records.some(item => item.id === first.record_id));
    assert(packet.snapshot.records.find(item => item.id === decision.record_id).reopened_by_event_id === withdrawn.event_id);

    const secondDecision = await record(client, "workflow", "decision-dispute", {
      type: "decision", content: "second decision", closure_basis: [second.record_id],
    });
    const disputed = await client.ok("bb_record", {
      blackboard_id: "workflow", idempotency_key: "dispute-basis",
      action: "dispute", record_id: second.record_id,
    });
    assert.deepEqual(disputed.reopened_decisions, [secondDecision.record_id]);
    const disputedPacket = await client.ok("bb_packet", { blackboard_id: "workflow", record_ids: [secondDecision.record_id] });
    assert(disputedPacket.snapshot.records.find(item => item.id === secondDecision.record_id).reopened_by_event_id === disputed.event_id);

    await client.ok("bb_open", { id: "resolution" });
    const challengedClaim = await record(client, "resolution", "challenged-claim", {
      type: "claim", target_ids: ["challenged-target"],
      provenance: { source_id: "challenged-source", quote: "challenge quote", verification_status: "verified" },
    });
    const withdrawnClaim = await record(client, "resolution", "withdrawn-claim", {
      type: "claim", target_ids: ["withdrawn-target"],
      provenance: { source_id: "withdrawn-source", quote: "withdrawn quote", verification_status: "verified" },
    });
    await client.ok("bb_record", {
      blackboard_id: "resolution", idempotency_key: "withdraw-verified",
      action: "withdraw", record_id: withdrawnClaim.record_id,
    });
    const firstChallenge = await client.ok("bb_record", {
      blackboard_id: "resolution", idempotency_key: "challenge-one",
      action: "challenge", record_id: challengedClaim.record_id, content: "first challenge",
    });
    const secondChallenge = await client.ok("bb_record", {
      blackboard_id: "resolution", idempotency_key: "challenge-two",
      action: "challenge", record_id: challengedClaim.record_id, content: "second challenge",
    });
    const excluded = await client.ok("bb_check", { blackboard_id: "resolution" });
    assert.equal(excluded.distinct_verified_source_count, 0);
    assert.equal(excluded.target_support.find(item => item.target_id === "challenged-target").distinct_source_count, 0);
    assert.equal(excluded.target_support.find(item => item.target_id === "challenged-target").support_status, "unknown");
    assert.equal(excluded.target_support.find(item => item.target_id === "withdrawn-target").distinct_source_count, 0);
    assert.equal(excluded.target_support.find(item => item.target_id === "withdrawn-target").support_status, "unknown");

    await client.ok("bb_record", {
      blackboard_id: "resolution", idempotency_key: "resolve-first-challenge",
      action: "resolve", record_id: firstChallenge.record_id, content: "first resolution",
    });
    let resolutionPacket = await client.ok("bb_packet", { blackboard_id: "resolution" });
    let records = resolutionPacket.snapshot.records;
    assert.equal(records.find(item => item.id === challengedClaim.record_id).status, "disputed");
    assert.equal(records.find(item => item.id === firstChallenge.record_id).status, "resolved");
    assert.equal(records.find(item => item.id === secondChallenge.record_id).status, "active");
    assert.deepEqual((await client.ok("bb_check", { blackboard_id: "resolution" })).unresolved_challenges, [secondChallenge.record_id]);

    await client.ok("bb_record", {
      blackboard_id: "resolution", idempotency_key: "resolve-second-challenge",
      action: "resolve", record_id: secondChallenge.record_id, content: "second resolution",
    });
    resolutionPacket = await client.ok("bb_packet", { blackboard_id: "resolution" });
    records = resolutionPacket.snapshot.records;
    assert.equal(records.find(item => item.id === challengedClaim.record_id).status, "active");
    assert.equal(records.find(item => item.id === secondChallenge.record_id).status, "resolved");
    const reactivated = await client.ok("bb_check", { blackboard_id: "resolution" });
    assert.deepEqual(reactivated.distinct_verified_sources, ["challenged-source"]);
    assert.equal(reactivated.target_support.find(item => item.target_id === "challenged-target").distinct_source_count, 1);
    assert.equal(reactivated.target_support.find(item => item.target_id === "withdrawn-target").distinct_source_count, 0);

    const finalChallenge = await client.ok("bb_record", {
      blackboard_id: "resolution", idempotency_key: "challenge-before-claim-resolution",
      action: "challenge", record_id: challengedClaim.record_id, content: "final challenge",
    });
    await client.ok("bb_record", {
      blackboard_id: "resolution", idempotency_key: "resolve-disputed-claim",
      action: "resolve", record_id: challengedClaim.record_id, content: "claim resolution",
    });
    resolutionPacket = await client.ok("bb_packet", { blackboard_id: "resolution" });
    records = resolutionPacket.snapshot.records;
    assert.equal(records.find(item => item.id === challengedClaim.record_id).status, "resolved");
    assert.equal(records.find(item => item.id === finalChallenge.record_id).status, "resolved");
    assert.deepEqual((await client.ok("bb_check", { blackboard_id: "resolution" })).unresolved_challenges, []);

    await client.ok("bb_open", { id: "challenge-edges" });
    const edgeWithdrawnClaim = await record(client, "challenge-edges", "edge-withdrawn-claim", {
      type: "claim", target_ids: ["edge-withdrawn-target"],
      provenance: { source_id: "edge-withdrawn-source", quote: "withdrawn quote", verification_status: "verified" },
    });
    const edgeResolvedChallenge = await client.ok("bb_record", {
      blackboard_id: "challenge-edges", idempotency_key: "edge-resolved-challenge",
      action: "challenge", record_id: edgeWithdrawnClaim.record_id, content: "challenge withdrawn claim",
    });
    await client.ok("bb_record", {
      blackboard_id: "challenge-edges", idempotency_key: "edge-withdraw-claim",
      action: "withdraw", record_id: edgeWithdrawnClaim.record_id,
    });
    await client.ok("bb_record", {
      blackboard_id: "challenge-edges", idempotency_key: "edge-resolve-challenge",
      action: "resolve", record_id: edgeResolvedChallenge.record_id, content: "resolve challenge",
    });
    let edgePacket = await client.ok("bb_packet", { blackboard_id: "challenge-edges" });
    assert.equal(edgePacket.snapshot.records.find(item => item.id === edgeWithdrawnClaim.record_id).status, "withdrawn");
    assert.deepEqual((await client.ok("bb_check", { blackboard_id: "challenge-edges" })).distinct_verified_sources, []);

    const soleClaim = await record(client, "challenge-edges", "sole-claim", {
      type: "claim", target_ids: ["sole-target"],
      provenance: { source_id: "sole-source", quote: "sole quote", verification_status: "verified" },
    });
    const soleChallenge = await client.ok("bb_record", {
      blackboard_id: "challenge-edges", idempotency_key: "sole-challenge",
      action: "challenge", record_id: soleClaim.record_id, content: "sole challenge",
    });
    await client.ok("bb_record", {
      blackboard_id: "challenge-edges", idempotency_key: "withdraw-sole-challenge",
      action: "withdraw", record_id: soleChallenge.record_id,
    });
    edgePacket = await client.ok("bb_packet", { blackboard_id: "challenge-edges" });
    assert.equal(edgePacket.snapshot.records.find(item => item.id === soleClaim.record_id).status, "active");
    assert.deepEqual((await client.ok("bb_check", { blackboard_id: "challenge-edges" })).distinct_verified_sources, ["sole-source"]);

    const idempotentInput = {
      blackboard_id: "workflow", idempotency_key: "idempotent", action: "create",
      type: "observation", content: "only once",
    };
    const once = await client.ok("bb_record", idempotentInput);
    const twice = await client.ok("bb_record", idempotentInput);
    assert.equal(twice.event_id, once.event_id);
    assert.equal(twice.revision, once.revision);
    assert.equal(twice.deduped, true);
    const conflict = await client.call("bb_record", { ...idempotentInput, content: "different" });
    assert.equal(conflict.payload.error.code, "idempotency_conflict");

    await record(client, "workflow", "html-safety", { content: "<script>alert('xss')</script>" });
    const badExport = await client.call("bb_export", { blackboard_id: "workflow", filename: "../outside.html" });
    assert.equal(badExport.payload.ok, false);
    const exported = await client.ok("bb_export", { blackboard_id: "workflow" });
    const html = readFileSync(exported.html_path, "utf8");
    assert(!html.includes("<script>alert('xss')</script>"));
    assert(html.includes("&lt;script&gt;"));
    assert.equal(JSON.parse(readFileSync(exported.receipt_json_path, "utf8")).revision, exported.revision);
    assert(readFileSync(exported.receipt_md_path, "utf8").includes(`Revision: ${exported.revision}`));

    for (let index = 0; index < 12; index++) clients.push(await makeClient(serverPath, project));
    const before = (await client.ok("bb_packet", { blackboard_id: "workflow" })).revision;
    const writes = await Promise.all(Array.from({ length: concurrentWrites }, (_, index) => {
      const writer = clients[index % clients.length];
      return record(writer, "workflow", `concurrent-${index}`, {
        type: "observation", content: `unique-${index}`, target_ids: ["concurrent"],
      }).then(response => response.event_id);
    }));
    assert.equal(new Set(writes).size, concurrentWrites);
    const finalPacket = await client.ok("bb_packet", { blackboard_id: "workflow" });
    assert.equal(finalPacket.revision, before + concurrentWrites);
    const uniqueRecords = finalPacket.snapshot.records.filter(item => item.content.startsWith("unique-"));
    assert.equal(uniqueRecords.length, concurrentWrites);
    await client.ok("bb_open", { id: "stale-race" });
    const staleBoardDir = join(project, ".blackboard", "stale-race");
    const staleLock = join(staleBoardDir, ".lock");
    writeFileSync(staleLock, JSON.stringify({ token: "dead-owner", pid: 99999999 }));
    const staleTime = new Date(Date.now() - 60_000);
    utimesSync(staleLock, staleTime, staleTime);
    const staleWrites = await Promise.all(clients.slice(1).map((writer, index) => record(
      writer, "stale-race", `stale-race-${index}`, { content: `stale-write-${index}` },
    )));
    assert.equal(new Set(staleWrites.map(write => write.event_id)).size, 12);
    assert.equal(new Set(staleWrites.map(write => write.record_id)).size, 12);
    const stalePacket = await client.ok("bb_packet", { blackboard_id: "stale-race" });
    assert.equal(stalePacket.revision, 13);
    assert.equal(stalePacket.snapshot.records.filter(item => item.content.startsWith("stale-write-")).length, 12);
    assert.equal(stalePacket.snapshot.next_record_num, 13);
    assert.equal(readdirSync(staleBoardDir).filter(name => name.includes(".lock.reclaim.")).length, 0);

    await client.ok("bb_open", { id: "stale-guard" });
    const staleGuardDir = join(project, ".blackboard", "stale-guard");
    const staleGuardLock = join(staleGuardDir, ".lock");
    const abandonedSlot = join(staleGuardDir, ".lock.reclaim.dead-lock-owner.0");
    writeFileSync(staleGuardLock, JSON.stringify({ token: "dead-lock-owner", pid: 99999999 }));
    writeFileSync(abandonedSlot, JSON.stringify({
      pid: 99999999, hostname: hostname(), deadToken: "dead-lock-owner", slotIndex: 0,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    }));
    utimesSync(staleGuardLock, staleTime, staleTime);
    utimesSync(abandonedSlot, staleTime, staleTime);
    await record(client, "stale-guard", "after-abandoned-guard");
    assert(!readdirSync(staleGuardDir).some(name => name.includes(".lock.reclaim.")));

    await client.ok("bb_open", { id: "export-race" });
    for (let round = 0; round < 4; round++) {
      const exports = await Promise.all(clients.slice(1).map(async (writer, index) => {
        await record(writer, "export-race", `export-${round}-${index}`, { content: `export-${round}-${index}` });
        return writer.ok("bb_export", { blackboard_id: "export-race", filename: "graph.html" });
      }));
      const html = readFileSync(exports[0].html_path, "utf8");
      const htmlRevision = Number(/<header class="meta">Board export-race · revision (\d+)/.exec(html)?.[1]);
      const receipt = JSON.parse(readFileSync(exports[0].receipt_json_path, "utf8"));
      const receiptMarkdown = readFileSync(exports[0].receipt_md_path, "utf8");
      const expectedRevision = Math.max(...exports.map(item => item.revision));
      assert.equal(htmlRevision, expectedRevision);
      assert.equal(receipt.revision, expectedRevision);
      assert(receiptMarkdown.includes(`Revision: ${expectedRevision}`));
    }
    console.log(`${label}: six tools, resolutions, DecisionGuard, locked exports, 12-process stale-lock recovery, idempotency, ${concurrentWrites}/${concurrentWrites} concurrent writes passed`);
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})));
  }
}
