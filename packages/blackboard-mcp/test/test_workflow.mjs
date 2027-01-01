import assert from "node:assert/strict";
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "fs";
import { hostname, tmpdir } from "os";
import { join } from "path";
import { makeClient, record } from "./helpers.mjs";

export async function runWorkflow(serverPath, label, concurrentWrites = 150) {
  const project = mkdtempSync(join(tmpdir(), "bb-workflow-"));
  const clients = [];
  try {
    const client = await makeClient(serverPath, project);
    clients.push(client);
    // Lifecycle boards quote real files so that verified support is measured, not declared.
    const corpus = join(project, "lifecycle-corpus");
    mkdirSync(corpus);
    for (const [name, text] of [
      ["challenged-source", "challenge quote"], ["withdrawn-source", "withdrawn quote"],
      ["edge-withdrawn-source", "withdrawn quote"], ["sole-source", "sole quote"],
    ]) writeFileSync(join(corpus, name), text);
    const atlas = { corpus_dir: corpus, gen_cursor: "1" };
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
    assert.equal(check.distinct_verified_source_count, 0);
    assert.equal(check.distinct_declared_source_count, 2);
    assert.equal(check.evidence.find(item => item.record_id === unknown.record_id).grounding, "unknown");
    assert.equal(check.target_support.find(item => item.target_id === "alpha").support_status, "declared");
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

    // Transitive closure_basis reopening across derived claims, decision chains, and cycles.
    await client.ok("bb_open", { id: "transitive-reopen", atlas });
    for (const action of ["withdraw", "dispute", "challenge"]) {
      const obs = await record(client, "transitive-reopen", `tr-obs-${action}`, {
        type: "observation", standing: "established", content: `obs ${action}`,
        provenance: { source_id: "src-a", quote: "quote a", verification_status: "verified" },
      });
      const derived = await record(client, "transitive-reopen", `tr-derived-${action}`, {
        type: "claim", standing: "derived", content: `derived ${action}`,
        closure_basis: [obs.record_id],
      });
      const dec = await record(client, "transitive-reopen", `tr-dec-${action}`, {
        type: "decision", content: `decision ${action}`,
        closure_basis: [derived.record_id],
      });
      const res = await client.ok("bb_record", {
        blackboard_id: "transitive-reopen", idempotency_key: `tr-act-${action}`,
        action, record_id: obs.record_id,
        ...(action === "challenge" ? { content: "contradicts source" } : {}),
      });
      assert(res.reopened_decisions.includes(dec.record_id), `${action} must transitively reopen decision`);
      const pkt = await client.ok("bb_packet", { blackboard_id: "transitive-reopen", record_ids: [dec.record_id] });
      const rec = pkt.snapshot.records.find(item => item.id === dec.record_id);
      assert.equal(rec.status, "reopened");
      assert.equal(rec.reopened_by_event_id, res.event_id);
    }
    const chainObs = await record(client, "transitive-reopen", "chain-obs", {
      type: "observation", standing: "established", content: "chain root",
      provenance: { source_id: "src-b", quote: "quote b", verification_status: "verified" },
    });
    const chainDec1 = await record(client, "transitive-reopen", "chain-dec1", {
      type: "decision", content: "chain step 1", closure_basis: [chainObs.record_id],
    });
    const chainDec2 = await record(client, "transitive-reopen", "chain-dec2", {
      type: "decision", content: "chain step 2", closure_basis: [chainDec1.record_id],
    });
    const chainWithdraw = await client.ok("bb_record", {
      blackboard_id: "transitive-reopen", idempotency_key: "chain-withdraw",
      action: "withdraw", record_id: chainObs.record_id,
    });
    assert(chainWithdraw.reopened_decisions.includes(chainDec1.record_id));
    assert(chainWithdraw.reopened_decisions.includes(chainDec2.record_id));

    await client.ok("bb_open", { id: "resolution", atlas });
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

    await client.ok("bb_open", { id: "challenge-edges", atlas });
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

const readJson = path => JSON.parse(readFileSync(path, "utf8"));

export async function runContracts(serverPath, label) {
  const project = mkdtempSync(join(tmpdir(), "bb-contracts-"));
  const store = join(project, ".blackboard");
  const eventsOf = id => readFileSync(join(store, id, "events.jsonl"), "utf8");
  const seed = (id, name, text) => {
    mkdirSync(join(store, id), { recursive: true });
    writeFileSync(join(store, id, name), text);
  };
  let client = await makeClient(serverPath, project);
  const act = (board, key, action, record_id) => client.ok("bb_record", {
    blackboard_id: board, idempotency_key: key, action, record_id, content: key,
  });
  const add = async (board, key, fields) => (await record(client, board, key, fields)).record_id;
  try {
    // Distribution: one version everywhere.
    const { version } = readJson("package.json");
    assert.equal(version, "1.3.1");
    assert.equal(client.serverInfo.version, version);
    assert.equal(readJson("claude-plugin/.claude-plugin/plugin.json").version, version);
    assert.equal(readJson("package-lock.json").version, version);
    assert.equal(readJson("package-lock.json").packages[""].version, version);
    assert(readFileSync(new URL("../README.md", import.meta.url), "utf8").startsWith(`# Blackboard MCP ${version}`));
    assert(readFileSync(new URL("../claude-plugin/README.md", import.meta.url), "utf8").includes(`Version ${version}.`));

    // Distribution: every compiled file has a source, so nothing stale can be published.
    const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath ?? entry.path, entry.name).slice(dir.length + 1)).sort();
    assert.deepEqual(files("dist"), files("src").flatMap(name => [name.replace(/\.ts$/, ".d.ts"), name.replace(/\.ts$/, ".js")]).sort());

    // Frozen v1.0 replay: event logs and hashes captured from the released v1.0 server.
    for (const board of readJson(new URL("./fixture_v1_0.json", import.meta.url)).boards) {
      const log = board.events.map(event => `${JSON.stringify(event)}\n`).join("");
      seed(board.id, "events.jsonl", log);
      const args = { blackboard_id: board.id };
      assert.equal((await client.ok("bb_packet", args)).packet_id, board.packet_id);
      assert.equal((await client.ok("bb_packet", { ...args, record_ids: board.filtered.record_ids })).packet_id, board.filtered.packet_id);
      const exported = await client.ok("bb_export", args);
      assert.equal(exported.sha256, board.export_sha256);
      assert.equal(readJson(exported.receipt_json_path).sha256, board.export_sha256);
      // A dedupe hit proves the request hash is unchanged from v1.0.
      for (const request of board.requests) assert.equal((await client.ok("bb_record", request)).deduped, true);
      assert.equal(eventsOf(board.id), log);
    }

    // Frozen v1.1 replay: tags and standing added to the first two v1.0 events.
    const [openEvent, recordEvent] = structuredClone(readJson(new URL("./fixture_v1_0.json", import.meta.url)).boards
      .find(board => board.id === "frozen-v1").events.slice(0, 2));
    openEvent.payload.tags = ["x"];
    recordEvent.payload.standing = "derived";
    recordEvent.request_hash = "f7c4ae52734a778fdcb7868372d11735de85c1558f3422875e5d15891505b043";
    rmSync(join(store, "frozen-v1"), { recursive: true });
    seed("frozen-v1", "events.jsonl", `${JSON.stringify(openEvent)}\n${JSON.stringify(recordEvent)}\n`);
    assert.equal((await client.ok("bb_packet", { blackboard_id: "frozen-v1" })).packet_id,
      "2acb1a37ffd15f1f34223e549f682bfed728226398be9d3ea52cfbb511e6f5d2");
    // Dedupe compares the recomputed hash with the frozen one.
    const frozenRequest = { blackboard_id: "frozen-v1", idempotency_key: "k1", ...recordEvent.payload };
    assert.equal((await client.ok("bb_record", frozenRequest)).deduped, true);

    // Source identity: normalized before hashing, absent when omitted, and valid only on local sources.
    await client.ok("bb_open", { id: "identity" });
    const hash = "ab".repeat(32);
    const identify = (key, provenance) => client.call("bb_record", {
      blackboard_id: "identity", idempotency_key: key, content: "c", provenance,
    }).then(({ payload }) => payload, () => ({ ok: false }));
    const identified = await identify("id", { source_id: "a.txt", file_sha256: hash.toUpperCase(), locator: "  p. 3 " });
    assert.equal(identified.ok, true);
    assert.equal((await identify("id", { source_id: "a.txt", file_sha256: hash, locator: "p. 3" })).deduped, true);
    assert.equal((await identify("id", { source_id: "a.txt", file_sha256: hash })).error.code, "idempotency_conflict");
    assert.equal((await identify("bare", { source_id: "a.txt" })).ok, true);
    for (const [index, provenance] of [
      { source_id: "a.txt", file_sha256: "" }, { source_id: "a.txt", file_sha256: null }, { source_id: "a.txt", file_sha256: hash.slice(1) },
      { source_id: "a.txt", file_sha256: `${hash.slice(1)}g` }, { source_id: "a.txt", locator: " " },
      { file_sha256: hash }, { source_id: " ", locator: "p. 3" }, { source_id: "https://example.org/a", file_sha256: hash },
    ].entries()) assert.equal((await identify(`bad-${index}`, provenance)).ok, false, `invalid provenance ${index}`);
    const identityRecords = (await client.ok("bb_packet", { blackboard_id: "identity" })).snapshot.records;
    assert.deepEqual(identityRecords.map(item => item.provenance), [
      { source_id: "a.txt", quote: "", atlas_ptr: "", verification_status: "unknown", file_sha256: hash, locator: "p. 3" },
      { source_id: "a.txt", quote: "", atlas_ptr: "", verification_status: "unknown" },
    ]);
    assert.deepEqual(Object.keys(JSON.parse(eventsOf("identity").trim().split("\n")[2]).payload.provenance), ["source_id"]);

    // Atlas updates are explicit, idempotent events that touch nothing but the atlas.
    const first = { corpus_dir: "corpus", gen_cursor: "9" };
    const second = { corpus_dir: "corpus", gen_cursor: "10" };
    const update = (id, key, atlas, extra = {}) => client.call("bb_open", {
      id, update_atlas: true, idempotency_key: key, atlas, ...extra,
    }).then(({ payload }) => payload);
    await client.ok("bb_open", { id: "atlas", atlas: first });
    const basis = (await record(client, "atlas", "basis")).record_id;
    await record(client, "atlas", "decided", { type: "decision", closure_basis: [basis] });
    const recordsBefore = (await client.ok("bb_packet", { blackboard_id: "atlas" })).snapshot.records;
    const logBefore = eventsOf("atlas");
    for (const extra of [{}, { update_atlas: false, idempotency_key: "ignored" }]) {
      assert.deepEqual((await client.ok("bb_open", { id: "atlas", atlas: second, ...extra })).atlas, first);
    }
    for (const [code, attempt] of [
      ["not_found", ["atlas-missing", "k", second]],
      ["invalid_id", [undefined, "k", second]],
      ["invalid_atlas_update", ["atlas", "k", undefined]],
      ["invalid_atlas_update", ["atlas", "k", { ...second, gen_cursor: " " }]],
      ["invalid_idempotency_key", ["atlas", undefined, second]],
      ["invalid_idempotency_key", ["atlas", " ", second]],
      ["invalid_atlas_update", ["atlas", "k", second, { mode: "list" }]],
      ["invalid_atlas_update", ["atlas", "k", second, { task: "t" }]],
      ["invalid_atlas_update", ["atlas", "k", second, { tags: [] }]],
      ["invalid_atlas_update", ["atlas", "k", second, { constraints: [] }]],
      ["atlas_corpus_mismatch", ["atlas", "k", { ...second, corpus_dir: "other" }]],
      ["idempotency_conflict", ["atlas", "basis", second]],
    ]) assert.equal((await update(...attempt)).error?.code, code, JSON.stringify(attempt));
    assert(!existsSync(join(store, "atlas-missing")));
    assert.equal(eventsOf("atlas"), logBefore);
    const updated = await update("atlas", "audit", second);
    assert.deepEqual([updated.ok, updated.created, updated.deduped, updated.revision, updated.atlas], [true, false, false, 4, second]);
    await client.close();
    client = await makeClient(serverPath, project);
    const repeated = await update("atlas", "audit", second);
    assert.deepEqual([repeated.deduped, repeated.event_id, repeated.revision], [true, updated.event_id, 4]);
    assert.equal((await update("atlas", "audit", first)).error.code, "idempotency_conflict");
    assert.equal((await update("atlas", "audit-again", second)).revision, 5);
    const atlasCheck = await client.ok("bb_check", { blackboard_id: "atlas", atlas: second });
    assert.deepEqual([atlasCheck.atlas.cursor_matches, atlasCheck.atlas.corpus_matches], [true, true]);
    assert.deepEqual((await client.ok("bb_packet", { blackboard_id: "atlas" })).snapshot.records, recordsBefore);
    assert.equal((await record(client, "atlas", "after-update")).record_id, "r3");
    await client.ok("bb_open", { id: "atlas-unbound" });
    assert.deepEqual((await update("atlas-unbound", "bind", second)).atlas, second);

    // Idempotency across restart.
    await client.ok("bb_open", { id: "idempotent" });
    const request = { blackboard_id: "idempotent", idempotency_key: "k", type: "claim", content: "c", standing: "derived" };
    const plain = { blackboard_id: "idempotent", idempotency_key: "plain", type: "claim", content: "c" };
    const original = await client.ok("bb_record", request);
    await client.ok("bb_record", plain);
    await client.close();
    client = await makeClient(serverPath, project);
    const retried = await client.ok("bb_record", request);
    assert.deepEqual([retried.deduped, retried.event_id], [true, original.event_id]);
    assert.equal((await client.ok("bb_record", plain)).deduped, true);
    for (const changed of [{ ...request, standing: "established" }, { ...request, standing: undefined }, { ...plain, standing: "derived" }]) {
      assert.equal((await client.call("bb_record", changed)).payload.error.code, "idempotency_conflict");
    }
    const idempotentEvents = eventsOf("idempotent").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(Object.keys(idempotentEvents[0].payload).sort(), ["atlas", "constraints", "id", "task"]);
    assert.deepEqual(Object.keys(idempotentEvents[2].payload).sort(), ["content", "type"]);
    const idempotentBoard = (await client.ok("bb_packet", { blackboard_id: "idempotent" })).snapshot;
    assert.equal(idempotentBoard.records[0].standing, "derived");
    assert(!("standing" in idempotentBoard.records[1]) && !("tags" in idempotentBoard));

    // Discovery.
    const tagged = await client.ok("bb_open", { id: "tagged", tags: [" Alpha ", "alpha", "", "  ", "BETA"], constraints: ["same", "same"] });
    assert.deepEqual(tagged.tags, ["alpha", "beta"]);
    assert.deepEqual(tagged.constraint_entries, [
      { constraint_id: "constraint_1", text: "same" }, { constraint_id: "constraint_2", text: "same" },
    ]);
    const beforeReopen = eventsOf("tagged");
    const reopened = await client.ok("bb_open", { id: "tagged", task: "new", tags: ["other"], constraints: ["new"] });
    assert.deepEqual([reopened.created, reopened.revision, reopened.tags, reopened.constraints], [false, 1, ["alpha", "beta"], ["same", "same"]]);
    assert.equal(eventsOf("tagged"), beforeReopen);
    assert.deepEqual((await client.ok("bb_open", { id: "untagged", tags: [" "] })).tags, []);
    assert(!eventsOf("untagged").includes('"tags"'));
    for (const [id, created_at] of [["tie-b", "2020-01-02"], ["tie-a", "2020-01-02"], ["tie-old", "2020-01-01"]]) {
      seed(id, "events.jsonl", `${JSON.stringify({
        event_id: id, revision: 1, idempotency_key: `open-${id}`, action: "open", request_hash: "",
        payload: { id, task: "", constraints: [], tags: ["tie"], atlas: null }, created_at: `${created_at}T00:00:00.000Z`,
      })}\n`);
    }
    seed("unreadable", "state.json", "{");
    const list = async tag => (await client.ok("bb_open", { mode: "list", tag })).boards;
    const ids = async tag => (await list(tag)).map(board => board.blackboard_id);
    assert.deepEqual(await ids(" TIE "), ["tie-a", "tie-b", "tie-old", "unreadable"]);
    assert.deepEqual(await ids("alpha"), ["tagged", "unreadable"]);
    assert.deepEqual(await ids("alph"), ["unreadable"]);
    assert.equal((await list("alpha")).at(-1).error.code, "snapshot_corrupt");
    const everything = await list();
    assert.deepEqual(await list("  "), everything);
    assert.deepEqual(everything.slice(-4).map(board => board.blackboard_id), ["tie-a", "tie-b", "tie-old", "unreadable"]);
    assert.equal(everything.at(-1).error.code, "snapshot_corrupt");
    assert.deepEqual(everything.find(board => board.blackboard_id === "untagged").tags, []);

    // Coordination records are visible work items, never evidence.
    await client.ok("bb_open", { id: "coordination" });
    const claim = await add("coordination", "claim", {
      type: "claim", target_ids: ["t"], anchors: ["shared"],
      provenance: { source_id: "s", quote: "q", verification_status: "verified" },
    });
    const measure = async () => {
      const check = await client.ok("bb_check", { blackboard_id: "coordination" });
      return [check.grounding_status, check.distinct_verified_sources, check.distinct_declared_sources, check.target_support];
    };
    const baseline = await measure();
    assert.deepEqual(baseline.slice(0, 3), ["declared", [], ["s"]]);
    const question = await add("coordination", "question", { type: "question", target_ids: ["t", "only-asked"], anchors: ["shared"] });
    const handoff = await add("coordination", "handoff", {
      type: "handoff", target_ids: ["t"], anchors: ["shared"], links: [{ target_id: question }], closure_basis: [claim],
      provenance: { source_id: "elsewhere", quote: "q", verification_status: "verified" },
    });
    const failed = await add("coordination", "failed-question", {
      type: "question", target_ids: ["t"], provenance: { source_id: "x", verification_status: "failed" },
    });
    assert.deepEqual(await measure(), baseline);
    let check = await client.ok("bb_check", { blackboard_id: "coordination" });
    assert.equal(check.evidence.length, 4);
    assert.equal(check.evidence.find(item => item.record_id === failed).grounding, "failed");
    assert.deepEqual([check.open_questions, check.handoffs], [[question, failed], [handoff]]);
    let links = await client.ok("bb_links", { blackboard_id: "coordination" });
    assert.deepEqual([links.unlinked_shared_anchor_pairs, links.orphan_assertions], [[], []]);
    const packet = await client.ok("bb_packet", { blackboard_id: "coordination", record_ids: [handoff] });
    assert.deepEqual(packet.snapshot.records.map(item => item.id), [claim, question, handoff]);
    await act("coordination", "dispute-question", "dispute", question);
    links = await client.ok("bb_links", { blackboard_id: "coordination" });
    assert.deepEqual(links.active_disputes, [question]);
    let summary = await client.ok("bb_open", { id: "coordination" });
    assert.deepEqual([summary.open_questions, summary.handoffs], [[question, failed], [handoff]]);
    await act("coordination", "withdraw-question", "withdraw", failed);
    await act("coordination", "resolve-question", "resolve", question);
    await act("coordination", "resolve-handoff", "resolve", handoff);
    const decision = await add("coordination", "decision", { type: "decision", closure_basis: [claim] });
    const challenge = (await act("coordination", "challenge", "challenge", claim)).record_id;
    const outstanding = { open_questions: [], handoffs: [], unresolved_challenges: [challenge], reopened_decisions: [decision] };
    summary = await client.ok("bb_open", { id: "coordination" });
    check = await client.ok("bb_check", { blackboard_id: "coordination" });
    const listed = (await list()).find(board => board.blackboard_id === "coordination");
    for (const [key, expected] of Object.entries(outstanding)) {
      assert.deepEqual(summary[key], expected);
      assert.deepEqual(check[key], expected);
      assert.equal(listed[key], expected.length);
    }

    // Resolving a question creates a `resolution` record. That answer is substantive, not coordination,
    // so its grounding counts: an unsupported answer downgrades the aggregate, a supported one does not.
    await client.ok("bb_open", { id: "answers" });
    const cited = { source_id: "s", quote: "q", verification_status: "verified" };
    const answersStatus = async () => (await client.ok("bb_check", { blackboard_id: "answers" })).grounding_status;
    await add("answers", "claim", { type: "claim", provenance: cited });
    const supportedQuestion = await add("answers", "supported-question", { type: "question" });
    const unsupportedQuestion = await add("answers", "unsupported-question", { type: "question" });
    assert.equal(await answersStatus(), "declared");
    await client.ok("bb_record", {
      blackboard_id: "answers", idempotency_key: "supported-answer", action: "resolve",
      record_id: supportedQuestion, content: "answer", provenance: cited,
    });
    assert.equal(await answersStatus(), "declared");
    const answer = (await act("answers", "unsupported-answer", "resolve", unsupportedQuestion)).record_id;
    assert.equal(await answersStatus(), "unknown");
    const answers = (await client.ok("bb_packet", { blackboard_id: "answers" })).snapshot.records;
    assert.equal(answers.find(item => item.id === answer).type, "resolution");

    // Constraint references.
    await client.ok("bb_open", { id: "constraints", constraints: ["exact text"] });
    await add("constraints", "matched", { constraint_ids: ["constraint_1", "exact text"] });
    const unmatched = await add("constraints", "unmatched", { constraint_ids: ["constraint_1", "constraint_2", "Exact text"] });
    const retired = await add("constraints", "retired", { constraint_ids: ["nope"] });
    await act("constraints", "retire", "withdraw", retired);
    const answered = await add("constraints", "answered", { type: "question", constraint_ids: ["constraint_1", "gone"] });
    await act("constraints", "answer", "resolve", answered);
    check = await client.ok("bb_check", { blackboard_id: "constraints" });
    assert.deepEqual(check.unmatched_constraint_ids, [
      { record_id: unmatched, constraint_ids: ["constraint_2", "Exact text"] },
      { record_id: retired, constraint_ids: ["nope"] },
      { record_id: answered, constraint_ids: ["gone"] },
    ]);
    const onEmpty = await add("untagged", "no-constraints", { constraint_ids: ["constraint_1"] });
    check = await client.ok("bb_check", { blackboard_id: "untagged" });
    assert.deepEqual(check.unmatched_constraint_ids, [{ record_id: onEmpty, constraint_ids: ["constraint_1"] }]);

    // Standing and hypothesis propagation.
    await client.ok("bb_open", { id: "standing" });
    const flagged = async id => (await client.ok("bb_check", { blackboard_id: id })).decisions_with_hypothesis_basis;
    const on = (key, closure_basis, fields = {}) => add("standing", key, { type: "claim", closure_basis, ...fields });
    const decide = (key, closure_basis, fields = {}) => on(key, closure_basis, { type: "decision", ...fields });
    const hypothesis = await on("hypothesis", [], { standing: "hypothesis" });
    const established = await on("established", [], { standing: "established" });
    const left = await on("left", [hypothesis], { standing: "derived" });
    const right = await on("right", [hypothesis]);
    const direct = await decide("direct", [hypothesis]);
    const transitive = await decide("transitive", [left]);
    const diamond = await decide("diamond", [left, right]);
    await decide("clean", [established]);
    await decide("link-only", [established], {
      links: [{ target_id: hypothesis }], target_ids: [hypothesis], anchors: [hypothesis], standing: "hypothesis",
    });
    const inactiveDecision = await decide("inactive-decision", [hypothesis]);
    await act("standing", "retire-decision", "withdraw", inactiveDecision);
    assert.deepEqual(await flagged("standing"), [direct, transitive, diamond]);
    check = await client.ok("bb_check", { blackboard_id: "standing" });
    assert.deepEqual(check.by_standing.established, { count: 1, record_ids: [established] });
    assert.deepEqual(check.by_standing.derived, { count: 1, record_ids: [left] });
    assert.equal(check.by_standing.hypothesis.count, 2);
    const html = readFileSync((await client.ok("bb_export", { blackboard_id: "standing" })).html_path, "utf8");
    assert(html.includes(`<dt>Decisions with hypothesis basis (3)</dt><dd>${direct}, ${transitive}, ${diamond}</dd>`));
    await act("standing", "retire-hypothesis", "resolve", hypothesis);
    assert.deepEqual(await flagged("standing"), []);
    check = await client.ok("bb_check", { blackboard_id: "standing" });
    assert.equal(check.by_standing.hypothesis.count, 1);

    // Cycles and missing references only arise in migrated boards; r4 is absent until recorded below.
    seed("cyclic", "state.json", JSON.stringify({ schema_version: 2, id: "cyclic", records: [
      { id: "r1", type: "decision", content: "d", closure_basis: ["r2"] },
      { id: "r2", type: "claim", content: "a", closure_basis: ["r3", "ghost"] },
      { id: "r3", type: "claim", content: "b", closure_basis: ["r2", "r1", "r4"] },
    ] }));
    assert.deepEqual(await flagged("cyclic"), []);
    assert.equal(await add("cyclic", "late", { type: "claim", standing: "hypothesis" }), "r4");
    assert.deepEqual(await flagged("cyclic"), ["r1"]);
    console.log(`${label}: v1.0 and v1.1 replay, source identity, atlas updates, idempotency, discovery, coordination, answers, constraints, standing, and distribution contracts passed`);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function runGrounding(serverPath, label) {
  const project = mkdtempSync(join(tmpdir(), "bb-grounding-"));
  const corpus = join(project, "corpus");
  const outside = join(project, "outside");
  mkdirSync(join(corpus, "sub"), { recursive: true });
  mkdirSync(outside);
  const quote = "the exact quote";
  // Ends with accents stored as separate marks (e + U+0301), a second encoding of the same letters.
  writeFileSync(join(corpus, "good.txt"), `Before the\r\n\texact   quote after Cafe\u0301 \u092a\u0922\u093c\u093e \ufb01rst`);
  writeFileSync(join(corpus, "sub", "nested.txt"), quote);
  writeFileSync(join(corpus, "paper.pdf"), quote);
  writeFileSync(join(corpus, "nul.txt"), `${quote}\0`);
  writeFileSync(join(corpus, "limit.txt"), quote.padEnd(10 * 1024 * 1024, "x"));
  writeFileSync(join(corpus, "large.txt"), quote.padEnd(10 * 1024 * 1024 + 1, "x"));
  writeFileSync(join(outside, "secret.txt"), quote);
  writeFileSync(join(project, "outside.txt"), quote);
  symlinkSync(outside, join(corpus, "junction"), "junction");
  symlinkSync(join(corpus, "sub"), join(corpus, "inner"), "junction");

  // [source_id, provenance overrides, grounding, check_reason]
  const cases = [
    ["good.txt", { quote: "  the exact\nquote " }, "verified", "file_quote_verified"],
    ["sub/nested.txt", {}, "verified", "file_quote_verified"],
    ["inner/nested.txt", {}, "verified", "file_quote_verified"],
    ["limit.txt", {}, "verified", "file_quote_verified"],
    ["good.txt", { quote: "a paraphrased quote" }, "failed", "quote_mismatch"],
    ["good.txt", { quote: "The exact quote" }, "failed", "quote_mismatch"],
    ["missing.txt", {}, "failed", "source_missing"],
    ["sub", {}, "failed", "source_missing"],
    [".", {}, "failed", "source_missing"],
    ["bad\0name", {}, "failed", "source_missing"],
    ["../outside.txt", {}, "failed", "source_escape"],
    ["..\\outside.txt", {}, "failed", "source_escape"],
    ["sub/../../outside.txt", {}, "failed", "source_escape"],
    ["junction/secret.txt", {}, "failed", "source_escape"],
    [join(corpus, "good.txt"), {}, "failed", "source_escape"],
    ["/good.txt", {}, "failed", "source_escape"],
    ["C:good.txt", {}, "failed", "source_escape"],
    ["\\\\server\\share\\good.txt", {}, "failed", "source_escape"],
    ["paper.pdf", {}, "declared", "binary_source_unparsed"],
    ["nul.txt", {}, "declared", "binary_source_unparsed"],
    ["large.txt", {}, "declared", "source_too_large"],
    ["good.txt", { quote: "", atlas_ptr: "ptr" }, "declared", "no_quote_to_verify"],
    ["good.txt", { quote: " " }, "declared", "no_quote_to_verify"],
    ["good.txt", { quote: "" }, "unknown", "unverified"],
    ["", {}, "unknown", "unverified"],
    ["good.txt", { verification_status: "unknown" }, "unknown", "unverified"],
    ["good.txt", { verification_status: "failed" }, "failed", "agent_marked_failed"],
    ["good.txt", { quote: "after Caf\u00e9" }, "verified", "file_quote_verified"],
    ["good.txt", { quote: "\u092a\u095d\u093e" }, "verified", "file_quote_verified"],
    ["good.txt", { quote: "after Cafe " }, "failed", "quote_mismatch"],
    ["good.txt", { quote: "first" }, "failed", "quote_mismatch"],
  ];
  const clients = [];
  const start = async env => { clients.push(await makeClient(serverPath, project, env)); return clients.at(-1); };
  const check = (client, blackboard_id) => client.ok("bb_check", { blackboard_id });
  const verified = (source_id, overrides = {}) => ({ source_id, quote, verification_status: "verified", ...overrides });
  try {
    const plain = await start();
    const configured = await start({ BLACKBOARD_CORPUS_DIR: corpus });
    const fill = async (client, id, atlas) => {
      await client.ok("bb_open", { id, atlas });
      for (const [index, [source_id, overrides]] of cases.entries()) {
        await record(client, id, `case-${index}`, { type: "claim", target_ids: [`t${index}`], provenance: verified(source_id, overrides) });
      }
    };
    const assertCases = async (client, id, autoPinned = false) => {
      const before = await client.ok("bb_packet", { blackboard_id: id });
      const state = readFileSync(join(project, ".blackboard", id, "state.json"), "utf8");
      const result = await check(client, id);
      const pinnedDeclaredIndexes = new Set([18, 19, 20, 21]);
      for (const [index, [source_id, , grounding, check_reason]] of cases.entries()) {
        const { record_id, verification_status, file_check, ...measured } = result.evidence[index];
        const expectedReason = autoPinned && pinnedDeclaredIndexes.has(index) ? "file_hash_matched" : check_reason;
        assert.deepEqual(measured, { grounding, check_reason: expectedReason, source_id }, `${id} case ${index}`);
        if (autoPinned && (index <= 5 || pinnedDeclaredIndexes.has(index) || index >= 25)) {
          assert.equal(file_check?.file_status, "matched", `${id} case ${index} auto-pin file_check`);
        } else {
          assert.equal(file_check, undefined, `${id} case ${index} must not auto-pin`);
        }
        const canonicalVerified = source_id === "inner/nested.txt" ? "sub/nested.txt" : source_id;
        const support = result.target_support.find(item => item.target_id === `t${index}`);
        assert.deepEqual([support.support_status, support.verified_source_ids, support.declared_source_ids, support.distinct_source_count], [
          grounding, grounding === "verified" ? [canonicalVerified] : [], grounding === "declared" ? [source_id] : [], Number(grounding === "verified"),
        ]);
      }
      assert.equal(result.grounding_status, "failed");
      // inner/nested.txt resolves via junction to sub/nested.txt -> 3 canonical verified files, not 4.
      assert.deepEqual(result.distinct_verified_sources, ["good.txt", "limit.txt", "sub/nested.txt"]);
      assert.deepEqual(result.distinct_declared_sources, ["good.txt", "large.txt", "nul.txt", "paper.pdf"]);
      assert.deepEqual([result.distinct_verified_source_count, result.distinct_declared_source_count], [3, 4]);
      // Alias deduplication: ./good.txt and good.txt on the same target count as 1 verified source, preserving stored source_id.
      await record(client, id, "alias-a", { type: "claim", target_ids: ["t_alias"], provenance: verified("good.txt") });
      await record(client, id, "alias-b", { type: "claim", target_ids: ["t_alias"], provenance: verified("./good.txt") });
      await record(client, id, "alias-c", { type: "claim", target_ids: ["t_alias"], provenance: verified("sub\\nested.txt") });
      await record(client, id, "alias-d", { type: "claim", target_ids: ["t_alias"], provenance: verified("inner/nested.txt") });
      const aliased = await check(client, id);
      const aliasTarget = aliased.target_support.find(item => item.target_id === "t_alias");
      assert.deepEqual(aliasTarget, {
        target_id: "t_alias",
        verified_source_ids: ["good.txt", "sub/nested.txt"],
        declared_source_ids: [],
        distinct_source_count: 2,
        support_status: "verified",
      });
      assert.equal(aliased.distinct_verified_source_count, 3);
      assert.equal(aliased.evidence.at(-3).source_id, "./good.txt");
      assert.equal(aliased.evidence.at(-2).source_id, "sub\\nested.txt");
      // Measuring never touches persisted state or digests.
      const beforeAlias = await client.ok("bb_packet", { blackboard_id: id });
      const stateAfterAlias = readFileSync(join(project, ".blackboard", id, "state.json"), "utf8");
      await check(client, id);
      assert.equal((await client.ok("bb_packet", { blackboard_id: id })).packet_id, beforeAlias.packet_id);
      assert.equal(readFileSync(join(project, ".blackboard", id, "state.json"), "utf8"), stateAfterAlias);
      assert(!stateAfterAlias.includes("check_reason") && !stateAfterAlias.includes("canonical_source"));
    };
    await fill(plain, "unpinned");
    await assertCases(configured, "unpinned", false);
    await fill(plain, "by-atlas", { corpus_dir: corpus, gen_cursor: "1" });
    await assertCases(plain, "by-atlas", true);
    await fill(configured, "by-env");
    await assertCases(configured, "by-env", true);

    // The same board without a corpus: nothing is verified, whatever the agent declared.
    const unchecked = await check(plain, "by-env");
    assert(unchecked.evidence.every(item => item.grounding !== "verified"));
    assert.deepEqual([unchecked.evidence[0].grounding, unchecked.evidence[0].check_reason], ["declared", "self_declared_no_corpus_check"]);
    assert.deepEqual(unchecked.distinct_verified_sources, []);

    // The board's corpus takes precedence; an unusable one is not silently replaced by the environment's.
    for (const [id, corpus_dir, expected] of [
      ["precedence", outside, "source_missing"], ["blank", "", "file_quote_verified"],
      ["absent", join(project, "absent"), "self_declared_no_corpus_check"],
      ["not-a-directory", join(project, "outside.txt"), "self_declared_no_corpus_check"],
    ]) {
      await configured.ok("bb_open", { id, atlas: { corpus_dir, gen_cursor: "1" } });
      await record(configured, id, "claim", { provenance: verified("good.txt") });
      assert.equal((await check(configured, id)).evidence[0].check_reason, expected, id);
    }

    // Aggregate precedence: failed > unknown > declared > verified; one verified source still supports a target.
    await configured.ok("bb_open", { id: "aggregate" });
    const measure = async () => {
      const result = await check(configured, "aggregate");
      return [result.grounding_status, result.target_support[0]?.support_status];
    };
    const add = (key, provenance) => record(configured, "aggregate", key, { target_ids: ["t"], provenance });
    assert.deepEqual(await measure(), ["unknown", undefined]);
    const first = await add("verified", verified("good.txt"));
    assert.deepEqual(await measure(), ["verified", "verified"]);
    await add("declared", verified("paper.pdf"));
    assert.deepEqual(await measure(), ["declared", "verified"]);
    await add("unknown");
    assert.deepEqual(await measure(), ["unknown", "verified"]);
    await configured.ok("bb_record", { blackboard_id: "aggregate", idempotency_key: "dispute", action: "dispute", record_id: first.record_id });
    assert.deepEqual(await measure(), ["unknown", "declared"]);
    await add("failed", verified("missing.txt"));
    assert.deepEqual(await measure(), ["failed", "failed"]);

    // Basis: unknown assertions are supported only by dependencies that are verified all the way down.
    let seeded = 0;
    const checkGraph = async (nodes, client = configured) => {
      const id = `graph-${++seeded}`;
      const events = [
        { action: "open", payload: { id, task: "", constraints: [], atlas: null } },
        // Seeded as events because the API rejects the forward and missing references some graphs need.
        ...nodes.map(({ source, basis, action = "record", ...fields }) => ({
          action, payload: { type: "claim", content: "c", closure_basis: basis || [], ...(source ? { provenance: verified(source) } : {}), ...fields },
        })),
      ].map((event, index) => ({
        event_id: `${id}-${index}`, revision: index + 1, idempotency_key: `k${index}`, request_hash: "", created_at: "2020-01-01T00:00:00.000Z", ...event,
      }));
      mkdirSync(join(project, ".blackboard", id), { recursive: true });
      writeFileSync(join(project, ".blackboard", id, "events.jsonl"), events.map(event => `${JSON.stringify(event)}\n`).join(""));
      const result = await check(client, id);
      return [result.grounding_status, result.supported_by_verified, result.ungrounded_record_ids];
    };
    const leaf = { source: "good.txt" };
    const after = (record_id, action) => ({ action, record_id });
    for (const [name, nodes, expected] of [
      ["chain", [leaf, { basis: ["r1"] }, { basis: ["r2"] }], ["supported", ["r2", "r3"], []]],
      ["forward reference", [{ basis: ["r2"] }, leaf], ["supported", ["r1"], []]],
      ["diamond", [leaf, { basis: ["r1"] }, { basis: ["r1", "r1"] }, { basis: ["r2", "r3"], type: "decision" }], ["supported", ["r2", "r3", "r4"], []]],
      ["all direct", [leaf, { ...leaf, basis: ["r1"] }], ["verified", [], []]],
      ["declared elsewhere", [leaf, { basis: ["r1"] }, { source: "paper.pdf" }], ["declared", ["r2"], []]],
      ["declared leaf", [leaf, { source: "paper.pdf" }, { basis: ["r1", "r2"] }], ["declared", [], []]],
      ["external leaf", [{ source: "doi:10.1000/182" }, { basis: ["r1"] }], ["declared", [], []]],
      ["failed leaf", [{ source: "missing.txt" }, { basis: ["r1"] }], ["failed", [], ["r2"]]],
      ["empty basis", [leaf, {}], ["unknown", [], ["r2"]]],
      ["unknown leaf", [leaf, {}, { basis: ["r1", "r2"] }], ["unknown", [], ["r2", "r3"]]],
      ["cycle", [leaf, { basis: ["r1", "r3"] }, { basis: ["r2"] }, { basis: ["r3"] }], ["unknown", [], ["r2", "r3", "r4"]]],
      ["verified cycle", [{ ...leaf, basis: ["r1"] }], ["unknown", [], ["r1"]]],
      ["missing reference", [leaf, { basis: ["r1", "ghost"] }], ["unknown", [], ["r2"]]],
      ["quoted intermediate", [leaf, { ...leaf, basis: ["ghost"] }, { basis: ["r2"] }], ["unknown", [], ["r2", "r3"]]],
      ["quoted hypothesis", [{ ...leaf, standing: "hypothesis" }, { basis: ["r1"] }], ["supported", ["r2"], []]],
      ["isolated unquoted hypothesis", [leaf, { standing: "hypothesis" }], ["verified", [], []]],
      ["unquoted hypothesis basis", [{ standing: "hypothesis" }, { basis: ["r1"] }], ["unknown", [], ["r2"]]],
      ["quoted decision on unquoted hypothesis", [{ standing: "hypothesis" }, { ...leaf, type: "decision", basis: ["r1"] }], ["unknown", [], ["r2"]]],
      ["unquoted hypothesis on verified leaf cannot transmit support", [leaf, { standing: "hypothesis", basis: ["r1"] }, { type: "decision", basis: ["r2"] }], ["unknown", [], ["r3"]]],
      ["quoted claim on resolved question fails closed", [{ type: "question" }, { ...after("r1", "resolve"), source: "good.txt" }, { ...leaf, basis: ["r1"] }], ["unknown", [], ["r3"]]],
      ["quoted claim on failed resolved challenge fails closed", [{ source: "missing.txt", type: "challenge" }, { ...after("r1", "resolve"), source: "good.txt" }, { ...leaf, basis: ["r1"] }], ["unknown", [], ["r3"]]],
      ["quoted claim on withdrawn premise", [leaf, { ...leaf, basis: ["r1"] }, after("r1", "withdraw")], ["unknown", [], ["r2"]]],
      ["quoted decision on open question", [{ type: "question" }, { ...leaf, type: "decision", basis: ["r1"] }], ["unknown", [], ["r2"]]],
      ["hypothesis-only board", [{ standing: "hypothesis" }], ["unknown", [], []]],
      ["resolved challenge cited by verified/external resolutions", [
        leaf,
        { ...leaf, type: "challenge", standing: "hypothesis" },
        { ...after("r2", "resolve"), source: "good.txt", basis: ["r2"] },
        { source: "doi:10.1000/182", type: "resolution", basis: ["r2"] },
        { type: "decision", basis: ["r1", "r3", "r4"] },
      ], ["declared", [], []]],
      ["derived standing alone", [leaf, { standing: "derived" }], ["unknown", [], ["r2"]]],
      ["disputed leaf", [leaf, { basis: ["r1"] }, after("r1", "dispute")], ["unknown", [], ["r1", "r2"]]],
      ["withdrawn leaf", [leaf, { basis: ["r1"] }, after("r1", "withdraw")], ["unknown", [], ["r2"]]],
      ["withdrawn records do not count", [leaf, {}, after("r2", "withdraw")], ["verified", [], []]],
      ["coordination leaf", [{ ...leaf, type: "question" }, { basis: ["r1"] }], ["unknown", [], ["r2"]]],
      ["unsupported resolution", [leaf, { type: "question" }, after("r2", "resolve")], ["unknown", [], ["r3"]]],
      ["supported resolution", [leaf, { type: "question" }, { ...after("r2", "resolve"), basis: ["r1"] }], ["supported", ["r3"], []]],
      ["links are navigation", [leaf, { links: [{ target_id: "r1", kind: "supports" }] }], ["unknown", [], ["r2"]]],
    ]) assert.deepEqual(await checkGraph(nodes), expected, name);
    // Deep chains neither overflow the stack nor lose support.
    const deep = await checkGraph([leaf, ...Array.from({ length: 400 }, (_, index) => ({ basis: [`r${index + 1}`] }))]);
    assert.deepEqual([deep[0], deep[1].length], ["supported", 400]);

    // External citations are declared whatever corpus is configured, and unsafe ones fail closed.
    const external = [
      "https://example.org/paper?id=1#s2", "HTTP://example.org", "doi:10.1000/182", "urn:isbn:0451450523", "arXiv:2101.00001v2",
    ];
    const unsafe = [
      "https://", "https:///path", "https://user:pw@example.org/", "https://@example.org/", "https://exa mple.org", " https://example.org",
      "https://example.org/a\\b", "https://example.org/a\0", "https://example.org/../a", "https://example.org/%2e%2e/a", "https://example.org/a%2F..%2Fb",
      "https://example.org/a%5c%2e%2e", "https://example.org/%252e%252e/a", "https://example.org/%zz", "https:example.org", "doi:", "doi:/etc/passwd",
      "urn://host/a", "doi:10.1000/../182", "file:///etc/passwd", "FILE:good.txt", "ftp://example.org/a", "C:\\good.txt", "\\\\server\\share\\good.txt",
    ];
    const cite = async (client, id) => {
      await client.ok("bb_open", { id });
      for (const [index, source_id] of [...external, ...unsafe].entries()) {
        await record(client, id, `cite-${index}`, { target_ids: ["t"], provenance: { source_id, verification_status: "verified" } });
      }
      return check(client, id);
    };
    const cited = await cite(configured, "external");
    for (const [index, item] of cited.evidence.entries()) {
      // Paths, unlike URIs, need a quote or pointer before they count as submitted for verification.
      const path = index >= external.length + unsafe.length - 2;
      assert.deepEqual([item.grounding, item.check_reason], index < external.length ? ["declared", "external_source"]
        : path ? ["unknown", "unverified"] : ["failed", "source_escape"], item.source_id);
    }
    assert.deepEqual(cited.distinct_declared_sources, [...external].sort());
    assert.deepEqual(cited.distinct_verified_sources, []);
    assert.deepEqual(cited.target_support[0].declared_source_ids, [...external].sort());
    assert.deepEqual((await cite(plain, "external-no-corpus")).evidence.map(item => item.check_reason), cited.evidence.map(item => item.check_reason));
    await configured.ok("bb_open", { id: "external-status" });
    for (const verification_status of [undefined, "unknown", "failed", "verified"]) {
      await record(configured, "external-status", `status-${verification_status}`, {
        provenance: { source_id: external[0], verification_status, locator: "p. 4" },
      });
    }
    assert.deepEqual((await check(configured, "external-status")).evidence.map(item => [item.grounding, item.check_reason, "file_check" in item]), [
      ["unknown", "unverified", false], ["unknown", "unverified", false], ["failed", "agent_marked_failed", false], ["declared", "external_source", false],
    ]);

    // Source identity and drift.
    const sha256 = data => createHash("sha256").update(data).digest("hex");
    const put = (name, data) => { writeFileSync(join(corpus, name), data); return sha256(data); };
    const absentHash = "0".repeat(64);
    const textHash = put("drift.txt", `${quote} v1`);
    const goodHash = sha256(readFileSync(join(corpus, "good.txt")));
    const binary = Buffer.alloc(11 * 1024 * 1024, 7);
    const binaryHash = put("clip.mp4", binary);
    const longHash = sha256(readFileSync(join(corpus, "large.txt")));
    writeFileSync(join(corpus, "huge.bin"), "");
    truncateSync(join(corpus, "huge.bin"), 512 * 1024 * 1024 + 1);
    // [provenance, grounding, check_reason, file_status, actual_sha256]
    const identities = [
      [verified("drift.txt", { file_sha256: textHash }), "verified", "file_quote_verified", "matched", textHash],
      [verified("./drift.txt", { file_sha256: textHash, quote: "absent" }), "failed", "quote_mismatch", "matched", textHash],
      [verified("drift.txt", { file_sha256: textHash, quote: undefined }), "declared", "file_hash_matched", "matched", textHash],
      [verified("drift.txt", { file_sha256: absentHash }), "failed", "source_changed", "changed", textHash],
      [verified("clip.mp4", { file_sha256: binaryHash, locator: "00:01:02" }), "declared", "file_hash_matched", "matched", binaryHash],
      [verified("large.txt", { file_sha256: longHash }), "declared", "file_hash_matched", "matched", longHash],
      [verified("nul.txt", { file_sha256: sha256(`${quote}\0`) }), "declared", "file_hash_matched", "matched", sha256(`${quote}\0`)],
      [verified("huge.bin", { file_sha256: absentHash }), "declared", "source_too_large", "unchecked"],
      [verified("missing.txt", { file_sha256: absentHash }), "failed", "source_missing", "missing"],
      [verified("../outside.txt", { file_sha256: absentHash }), "failed", "source_escape", "unchecked"],
      [verified("junction/secret.txt", { file_sha256: absentHash }), "failed", "source_escape", "unchecked"],
      [{ source_id: "good.txt", file_sha256: goodHash }, "unknown", "unverified", "matched", goodHash],
      [{ source_id: "good.txt", file_sha256: absentHash }, "failed", "source_changed", "changed", goodHash],
      [{ source_id: "huge.bin", file_sha256: absentHash }, "unknown", "unverified", "unchecked"],
      [verified("good.txt", { file_sha256: absentHash, verification_status: "failed" }), "failed", "agent_marked_failed", "changed", goodHash],
      [verified("drift.txt"), "verified", "file_quote_verified", "matched", textHash],
    ];
    await configured.ok("bb_open", { id: "matrix" });
    for (const [index, [provenance]] of identities.entries()) await record(configured, "matrix", `identity-${index}`, { provenance });
    const matrix = await check(configured, "matrix");
    for (const [index, [, grounding, check_reason, file_status, actual_sha256]] of identities.entries()) {
      const { grounding: g, check_reason: reason, file_check } = matrix.evidence[index];
      assert.deepEqual([g, reason, file_check], [grounding, check_reason, file_status && { file_status, ...(actual_sha256 ? { actual_sha256 } : {}) }], `identity ${index}`);
    }
    assert.deepEqual(matrix.stale_records.map(item => [item.record_id, item.reason, item.actual_sha256]), [
      ["r4", "source_changed", textHash], ["r9", "source_missing", undefined], ["r13", "source_changed", goodHash], ["r15", "source_changed", goodHash],
    ]);
    const uncheckedIdentity = await check(plain, "matrix");
    assert(uncheckedIdentity.evidence.every(item => item.file_check.file_status === "unchecked"));
    assert.deepEqual(uncheckedIdentity.stale_records, []);
    for (const name of ["huge.bin", "clip.mp4"]) rmSync(join(corpus, name));

    await configured.ok("bb_open", { id: "drift", atlas: { corpus_dir: corpus, gen_cursor: "1" } });
    const drift = async (key, closure_basis, fields = {}) => (await record(configured, "drift", key, { type: "claim", closure_basis, ...fields })).record_id;
    const hashed = verified("drift.txt", { file_sha256: textHash, locator: "line 1" });
    const source = await drift("source", [], { provenance: hashed });
    const asked = await drift("asked", [source], { type: "question" });
    const middle = await drift("middle", [source]);
    const transitive = await drift("transitive", [middle], { type: "decision" });
    const own = await drift("own", [], { type: "decision", provenance: hashed });
    await drift("via-question", [asked], { type: "decision" });
    await drift("unrelated", [], { type: "decision", links: [{ target_id: source }] });
    const retiredDecision = await drift("retired", [source], { type: "decision" });
    for (const [action, record_id] of [["withdraw", retiredDecision], ["resolve", middle]]) {
      await configured.ok("bb_record", { blackboard_id: "drift", idempotency_key: `${action}-drift`, action, record_id, content: action });
    }
    const driftDir = join(project, ".blackboard", "drift");
    const onDisk = () => readdirSync(driftDir).sort().map(name => [name, readFileSync(join(driftDir, name), "utf8")]);
    const boardBefore = onDisk();
    const staleness = async () => {
      const { stale_records, stale_reopen_candidates, reopened_decisions, evidence } = await check(configured, "drift");
      return { stale_records, stale_reopen_candidates, reopened_decisions, reason: evidence[0].check_reason };
    };
    const clean = { stale_records: [], stale_reopen_candidates: [], reopened_decisions: [], reason: "file_quote_verified" };
    assert.deepEqual(await staleness(), clean);
    const staleRow = { source_id: "drift.txt", locator: "line 1", expected_sha256: textHash };
    // The quote survives the edit, but the bytes the record was based on do not.
    const changedHash = put("drift.txt", `${quote} v2`);
    assert.deepEqual(await staleness(), {
      stale_records: [source, own].map(record_id => ({ record_id, ...staleRow, actual_sha256: changedHash, reason: "source_changed" })),
      stale_reopen_candidates: [transitive, own], reopened_decisions: [], reason: "source_changed",
    });
    const driftHtml = readFileSync((await configured.ok("bb_export", { blackboard_id: "drift" })).html_path, "utf8");
    assert(driftHtml.includes(`<dt>Stale decision candidates (2)</dt><dd>${transitive}, ${own}</dd>`));
    assert(driftHtml.includes(`<dt>Measured file identity</dt><dd>changed (${changedHash})</dd>`));
    rmSync(join(driftDir, "exports"), { recursive: true });
    rmSync(join(corpus, "drift.txt"));
    assert.deepEqual((await staleness()).stale_records, [source, own].map(record_id => ({ record_id, ...staleRow, reason: "source_missing" })));
    // Acknowledging a cursor does not clear drift; restoring the bytes does.
    assert.deepEqual(onDisk(), boardBefore);
    await configured.ok("bb_open", { id: "drift", update_atlas: true, idempotency_key: "ack", atlas: { corpus_dir: corpus, gen_cursor: "2" } });
    assert.deepEqual((await staleness()).stale_reopen_candidates, [transitive, own]);
    put("drift.txt", `${quote} v1`);
    assert.deepEqual(await staleness(), clean);
    // Resolving/withdrawing stale records moves them to historical_stale_records while still flagging un-updated active decisions.
    const changedAgain = put("drift.txt", `${quote} v3`);
    await configured.ok("bb_record", { blackboard_id: "drift", idempotency_key: "res-source", action: "resolve", record_id: source, content: "re-verified on v3" });
    await configured.ok("bb_record", { blackboard_id: "drift", idempotency_key: "wd-own", action: "withdraw", record_id: own });
    const afterClose = await check(configured, "drift");
    assert.deepEqual(afterClose.stale_records, []);
    assert.deepEqual(afterClose.historical_stale_records, [source, own].map(record_id => ({
      record_id, ...staleRow, actual_sha256: changedAgain, reason: "source_changed",
    })));
    assert.deepEqual(afterClose.stale_reopen_candidates, [transitive]);
    await configured.ok("bb_record", { blackboard_id: "drift", idempotency_key: "wd-transitive", action: "withdraw", record_id: transitive });
    const fullyCleared = await check(configured, "drift");
    assert.deepEqual(fullyCleared.stale_records, []);
    assert.deepEqual(fullyCleared.stale_reopen_candidates, []);
    assert.equal(fullyCleared.historical_stale_records.length, 2);

    // Grounding follows the corpus as it is now, and exports show it beside the agent's declaration.
    await configured.ok("bb_open", { id: "live" });
    await record(configured, "live", "claim", { provenance: verified("live.txt") });
    writeFileSync(join(corpus, "live.txt"), quote);
    assert.equal((await check(configured, "live")).grounding_status, "verified");
    writeFileSync(join(corpus, "live.txt"), "rewritten");
    assert.equal((await check(configured, "live")).evidence[0].check_reason, "quote_mismatch");
    const html = readFileSync((await configured.ok("bb_export", { blackboard_id: "live" })).html_path, "utf8");
    assert(html.includes("<dt>Grounding at export</dt><dd>failed (quote_mismatch)</dd>"));
    assert(html.includes("<dt>Agent-declared verification</dt><dd>verified</dd>"));
    // Directly challenging a decision must leave it disputed (not reopened), reopen downstream decisions,
    // and restore it to active when the challenge is resolved.
    await plain.ok("bb_open", { id: "direct-challenge" });
    const d1 = (await record(plain, "direct-challenge", "d1", { type: "decision", content: "primary decision" })).record_id;
    const d2 = (await record(plain, "direct-challenge", "d2", { type: "decision", content: "downstream decision", closure_basis: [d1] })).record_id;
    const ch = (await plain.ok("bb_record", {
      blackboard_id: "direct-challenge", idempotency_key: "ch-d1", action: "challenge", record_id: d1, content: "challenge d1",
    })).record_id;
    const snapDuring = JSON.parse(readFileSync(join(project, ".blackboard", "direct-challenge", "state.json"), "utf8"));
    assert.equal(snapDuring.records.find(r => r.id === d1).status, "disputed");
    assert.equal(snapDuring.records.find(r => r.id === d2).status, "reopened");
    await plain.ok("bb_record", {
      blackboard_id: "direct-challenge", idempotency_key: "res-ch-d1", action: "resolve", record_id: ch, content: "challenge cleared",
    });
    const snapAfter = JSON.parse(readFileSync(join(project, ".blackboard", "direct-challenge", "state.json"), "utf8"));
    assert.equal(snapAfter.records.find(r => r.id === d1).status, "active");
    assert.equal(snapAfter.records.find(r => r.id === d2).status, "reopened");

    // Upgrade 2: Server-side auto-pinning of file_sha256 preserves retry idempotency after disk edits and offline replay.
    const autoHash1 = put("autopin.txt", `${quote} initial`);
    await configured.ok("bb_open", { id: "autopin" });
    const autoReq = {
      blackboard_id: "autopin", idempotency_key: "ap-1", type: "observation", content: "auto pinned fact",
      provenance: verified("autopin.txt"),
    };
    const autoCreated = await configured.ok("bb_record", autoReq);
    assert.equal(autoCreated.auto_pinned_file_sha256, autoHash1);
    const autoPacketBefore = await configured.ok("bb_packet", { blackboard_id: "autopin" });
    // Missing/escaping sources succeed cleanly without auto-pinning.
    const noPin = await configured.ok("bb_record", {
      blackboard_id: "autopin", idempotency_key: "ap-miss", type: "observation", content: "missing source",
      provenance: verified("does-not-exist.txt"),
    });
    assert.equal(noPin.auto_pinned_file_sha256, undefined);
    // Mutate file on disk: same idempotency_key must dedupe (not conflict!), while bb_check flags source_changed.
    const autoHash2 = put("autopin.txt", `${quote} mutated`);
    const autoRetry = await configured.ok("bb_record", autoReq);
    assert.equal(autoRetry.deduped, true);
    assert.equal(autoRetry.auto_pinned_file_sha256, autoHash1);
    const autoCheck = await check(configured, "autopin");
    assert.deepEqual(autoCheck.stale_records.map(item => [item.record_id, item.reason, item.expected_sha256, item.actual_sha256]), [
      [autoCreated.record_id, "source_changed", autoHash1, autoHash2],
    ]);
    // Deleting the corpus file preserves offline replay packet_id byte-identically.
    rmSync(join(corpus, "autopin.txt"));
    const autoPacketAfter = await plain.ok("bb_packet", { blackboard_id: "autopin", record_ids: [autoCreated.record_id] });
    assert.equal(autoPacketAfter.snapshot.records[0].provenance.file_sha256, autoHash1);
    assert.equal(autoPacketBefore.snapshot.records[0].provenance.file_sha256, autoHash1);

    // Upgrade 3 & 4: bb_links observation-vs-commitment collisions + unconsumed_assertions + bb_check hygiene signals.
    await configured.ok("bb_open", { id: "hygiene", constraints: ["Constraint A", "Constraint B", "Constraint C"] });
    const hObs = (await record(configured, "hygiene", "h-obs", {
      type: "observation", standing: "established", content: "fact", anchors: [" Section 7.1 "],
      provenance: verified("good.txt"), constraint_ids: ["constraint_1"],
    })).record_id;
    const hHyp = (await record(configured, "hygiene", "h-hyp", {
      type: "claim", standing: "hypothesis", content: "open assumption", anchors: ["section 7.1"],
      constraint_ids: ["constraint_2"],
    })).record_id;
    const hUnused = (await record(configured, "hygiene", "h-unused", {
      type: "claim", standing: "derived", content: "unconsumed derived claim", closure_basis: [hObs],
    })).record_id;
    const hDec1 = (await record(configured, "hygiene", "h-d1", {
      type: "decision", standing: "derived", content: "first decision", closure_basis: [hObs], constraint_ids: ["constraint_1"],
    })).record_id;
    const hDec2 = (await record(configured, "hygiene", "h-d2", {
      type: "decision", standing: "derived", content: "competing global decision", closure_basis: [hObs],
    })).record_id;
    const hSup = (await record(configured, "hygiene", "h-sup", {
      type: "claim", standing: "derived", content: "supersedes unused", closure_basis: [hObs],
      links: [{ target_id: hUnused, kind: "supersedes" }],
    })).record_id;
    const hHand1 = (await record(configured, "hygiene", "h-hand1", { type: "handoff", content: "s1 handoff", constraint_ids: ["constraint_3"] })).record_id;
    await record(configured, "hygiene", "h-hand2", { type: "handoff", content: "s2 handoff" });

    const linksRes = await configured.ok("bb_links", { blackboard_id: "hygiene" });
    assert(linksRes.unlinked_shared_anchor_pairs.some(p =>
      p.record_a === hObs && p.record_b === hHyp && p.shared_anchors.includes("section 7.1") && p.distinct_sources === true),
      "observation-vs-hypothesis collision must be detected");
    assert(linksRes.unconsumed_assertions.includes(hUnused) && linksRes.unconsumed_assertions.includes(hSup));
    assert(!linksRes.unconsumed_assertions.includes(hObs), "hObs is consumed by hDec1");

    const hygCheck = await check(configured, "hygiene");
    assert.deepEqual(hygCheck.open_hypotheses, [hHyp]);
    assert.deepEqual(hygCheck.lifecycle_collisions, {
      superseded_active_records: [hUnused],
      competing_decisions: [hDec1, hDec2],
      prior_active_handoffs: [hHand1],
    });
    assert.deepEqual(hygCheck.uncovered_constraint_ids, ["constraint_2", "constraint_3"]);
    assert.deepEqual(hygCheck.constraints[0].active_record_ids, [hObs, hDec1]);
    assert.deepEqual(hygCheck.constraints[1].active_record_ids, []);
    assert.deepEqual(hygCheck.constraints[2].active_record_ids, []);

    console.log(`${label}: ${cases.length} grounding cases per corpus source, precedence, aggregation, basis graphs, external citations, drift, auto-pin, links, hygiene, and export passed`);
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})));
  }
}
