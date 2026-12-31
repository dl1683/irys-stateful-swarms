import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "fs";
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
    assert.equal(version, "1.1.0");
    assert.equal(client.serverInfo.version, version);
    assert.equal(readJson("claude-plugin/.claude-plugin/plugin.json").version, version);
    assert.equal(readJson("package-lock.json").version, version);
    assert.equal(readJson("package-lock.json").packages[""].version, version);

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
    console.log(`${label}: v1.0 replay, idempotency, discovery, coordination, answers, constraints, standing, and distribution contracts passed`);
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
  writeFileSync(join(corpus, "good.txt"), `Before the\r\n\texact   quote after`);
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
    const assertCases = async (client, id) => {
      const before = await client.ok("bb_packet", { blackboard_id: id });
      const state = readFileSync(join(project, ".blackboard", id, "state.json"), "utf8");
      const result = await check(client, id);
      for (const [index, [source_id, , grounding, check_reason]] of cases.entries()) {
        const { record_id, verification_status, ...measured } = result.evidence[index];
        assert.deepEqual(measured, { grounding, check_reason, source_id }, `${id} case ${index}`);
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
    await fill(plain, "by-atlas", { corpus_dir: corpus, gen_cursor: "1" });
    await assertCases(plain, "by-atlas");
    await fill(configured, "by-env");
    await assertCases(configured, "by-env");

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
    console.log(`${label}: ${cases.length} grounding cases per corpus source, precedence, aggregation, and export passed`);
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})));
  }
}
