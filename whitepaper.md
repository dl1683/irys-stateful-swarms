# Stateful Swarms for Document Intelligence

## Measurement, Auditability, and Persistent Analytical State

**Devansh — Irys AI (Iqidis, Inc.)**

**December 2026**

## Abstract

Long-context document work requires more than generating a fluent answer. A useful system must show what it found, what remains unresolved, which evidence supports each conclusion, and whether later evidence invalidates an earlier decision. We present a stateful swarm architecture built around a persistent blackboard and a measurement-driven investigation loop. The loop decomposes instructions into targets, extracts provenance-linked claims, measures cross-silo bridges, reconciles related evidence, and treats closure as defeasible. A standalone event-sourced Blackboard MCP server exposes the same measurement philosophy through six tools. Public benchmark snapshots and tracked examples provide inspectable artifacts without tying the architecture to a production model configuration. The contribution is not a prompting recipe; it is a state model for auditable investigation and revision.

**Repository:** https://github.com/dl1683/irys-stateful-swarms

## 1. Introduction

The basic document-analysis pipeline is linear: ingest sources, construct a prompt, generate an answer. That shape hides the most important questions. Which requirements remain open? Which facts came from independent sources? Which conclusions depend on a disputed observation? What changed when new evidence arrived?

A context window can hold text, but it is not a durable investigation ledger. Compaction can discard details whose relevance is not yet known. A new session can repeat extraction that has already been completed. Retrieval can recover a source passage without recovering the analysis previously derived from it.

Stateful swarms address these problems by making analytical state a first-class artifact. Workers still perform reading, comparison, calculation, verification, and synthesis, but their outputs enter a shared board with typed relationships. The final deliverable is one view of that state, not the only record of the work.

The design follows a simple principle: **more measurement, less guidance**. Instead of asking a model to be exhaustive and hoping the instruction is enough, the system maintains measurable targets, constraints, provenance links, unresolved bridges, and closure bases. Models make semantic judgments; deterministic code preserves and measures the resulting state.

## 2. The Blackboard as an Index

The blackboard is an index into evidence rather than a warehouse that duplicates every source. Its principal objects are sources, claims, targets, and constraints.

### Sources

Sources carry identity, metadata, and read state. Triage can use structural metadata before full text is materialized. When detailed analysis needs the original wording, the system resolves the source pointer instead of relying on a detached summary.

### Claims

Claims represent direct observations or derived conclusions. Each claim can carry source provenance, target bindings, support references, normalized anchors, and derivation links. Support references serve existing evidence hydration and synthesis. Derivation links record which claims produced a new conclusion and allow independent source identities to be resolved transitively.

A derived claim does not need to pretend that it has one primary source. Its provenance can remain a graph. This matters for comparisons, calculations, and reconciliations whose correctness depends on several independent documents.

### Targets and constraints

Targets are semantic questions that the investigation must close. They are not procedural instructions such as reading a particular file. A target can remain open, close with a stated basis, become blocked, or be waived with a reason.

Constraints preserve exact clauses from the user's instruction. They are not model-paraphrased advice. This provides a stable mapping between what the user requested and the records intended to satisfy that request.

## 3. A Measurement-Driven Loop

Execution begins by seeding targets and triaging sources. Each subsequent iteration measures the board, selects bounded actions, executes them, binds new claims to targets, and maintains the ledger. Synthesis begins only after this investigation process reaches a stop condition with an explicit reason.

The important distinction is between activity and progress. Reading another document adds activity; closing a target, deriving a supported conclusion, resolving a contradiction, or identifying a defensible blocker adds measurable progress. Board snapshots and events preserve both.

### Cross-silo bridge measurement

Claims extracted in different targets or from different sources can refer to the same entity, concept, clause, or date without sharing an explicit link. Normalized anchors make those potential relationships visible without another model call.

The bridge measurement examines active, non-failed claims and reports pairs that share an anchor across distinct targets or resolved source identities. Pairs already reconciled and direct ancestor-descendant pairs are excluded. The result includes the total number of unique bridges before any display limit is applied.

This produces a work signal rather than a textual reminder. The controller and receipt can see how many potentially related claims remain unreconciled.

### Reconciliation

A reconcile action revalidates the selected claims and their shared anchor, then presents their full text and provenance to a model caller. A valid synthesized claim records its direct derivation links and preserves support references. Its independent source identities are obtained through the derivation graph.

Failed, malformed, or duplicate-only responses do not mark a pair as reconciled. Only a valid, non-duplicate reconciliation removes the pair from future bridge measurements.

The capability is controlled by a utility flag that affects this signal alone. It does not enable web access or authorize additional tools.

## 4. Defeasible Closure

Closing a target records the claims that justify closure. This basis makes the decision revisable when the evidence changes.

Verification failure and supersession share a centralized invalidation path. When a claim is invalidated, the engine reopens any closed target whose closure basis references it. The previous basis remains in the event log. Invalidation also propagates through dependent derived claims, and targets relying on those conclusions reopen as well.

This behavior prevents a common consistency failure: new evidence discredits an observation, but a downstream conclusion remains closed because its dependency was never revisited. Defeasible closure makes revision part of normal state management rather than an exceptional cleanup operation.

## 5. Synthesis and Auditability

Synthesis allocates targets to declared deliverables and builds evidence packets from the board. One target can inform a narrative section, a structured table, or another output format while retaining the same underlying provenance.

Internal artifacts are separated from deliverables. Board snapshots, events, and receipts live beneath the loop state directory. Deliverables occupy their own output directory, including when a task declares a file whose name resembles an internal receipt.

Auditability applies to failures as well as successes. A reviewer can inspect whether a missing answer resulted from unread source material, an unbound claim, an unreconciled bridge, failed verification, or synthesis that omitted available evidence. These are different failures and require different repairs.

Confidence values are model-supplied or mechanically adjusted signals, not calibrated probabilities. They should be interpreted alongside provenance and verification state rather than treated as guarantees.

## 6. Latent Atlas Pairing

Corpus perception and investigation control are complementary responsibilities. Latent Atlas, provided by the Latent-Space Reasoning project, owns multimodal indexing, source pointers, live file watching, and corpus generation cursors. Stateful swarms owns targets, claims, reconciliation, invalidation, closure, and synthesis.

The connection uses a dynamic MCP stdio client. The client discovers tools over JSON-RPC without a static MCP SDK import. A Latent Atlas session manages one corpus and distinguishes an owned daemon from a shared index process.

Blackboard records can retain Atlas pointers. A board can also record a corpus identity and generation cursor, allowing a later measurement to compare the cursor associated with the evidence against the current corpus state. This makes staleness inspectable without moving corpus indexing into the investigation engine.

## 7. Standalone Blackboard MCP

The standalone Blackboard MCP server provides an event-sourced implementation of the same measurement model through exactly six tools:

| Tool | Measurement or mutation |
| --- | --- |
| `bb_open` | Create, reopen, or list boards |
| `bb_record` | Append typed records or apply lifecycle events |
| `bb_links` | Report unlinked shared anchors, disputes, reopened decisions, and orphan assertions |
| `bb_check` | Report grounding, distinct-source support, constraints, challenges, and Atlas cursor state |
| `bb_packet` | Return a full or dependency-closed immutable snapshot |
| `bb_export` | Write escaped interactive HTML and revision receipts |

Each board stores an event history, an atomically replaced snapshot, and exports. Unique event IDs, monotonic revisions, and idempotency keys support recovery and repeated callers. Dependency validation prevents links to unknown records. Withdrawing or disputing a record in a decision's closure basis reopens that decision atomically.

The server makes no model calls. It can be used independently for investigations, paired with Atlas source pointers, or inspected through interactive HTML exports.

## 8. Evaluation and Public Results

The evaluation rail separates generation from judging. An adapter loads public task inputs into a generation task and keeps criteria or rubrics in judge-only data. The unified loop sees the generation task; the adapter's scorer sees the judging data after generation.

This boundary prevents benchmark criteria from becoming hidden instructions. It also allows the same engine to run local tasks, legal benchmarks, and research benchmarks without benchmark-specific control logic.

Public snapshots include:

| Benchmark | Scope | Published result |
| --- | --- | --- |
| Harvey LAB | 2,010 tasks across 27 practice areas | 32.5% strict all-pass; 91.44% criteria macro; 62.7% of tasks at 95% or higher |
| DELTA | 15 research tasks and 273 criteria | 78.8% criteria met; 86.3% citation accuracy |

Every benchmark task starts with an empty investigation board. Public-set results are not represented as private-holdout measurements. Outputs are published for independent scoring, and the architecture is not attributed to a named production model.

## 9. Persistent State Without Benchmark Contamination

Persistent analytical state can reduce repeated work in a deployment. A later question can inspect existing claims and open targets instead of repeating every extraction. New source material can be compared with prior conclusions through provenance and derivation links.

Evaluation requires the opposite boundary. Benchmark tasks must not inherit state from other tasks or from judge-only material. Empty initial boards and separate generation and judging data preserve that isolation.

Persistence therefore means retaining structured, inspectable work where the operator intends it, not allowing benchmark knowledge to leak across tasks. Model weights remain unchanged; the accumulated asset is the evidence graph.

## 10. Limitations

A blackboard does not guarantee complete extraction or correct reasoning. It makes some omissions and inconsistencies visible, but source triage can still miss material, semantic binding can still fail, and synthesis can still omit supported content.

Bridge anchors indicate candidates for reconciliation, not proof that two claims should be merged. Reconciliation still requires semantic review. Likewise, a closure basis records dependency but does not prove that the original judgment was correct.

Public benchmark snapshots are measurements of complete runs, not controlled comparisons across every possible caller or deployment. Persistent-state benefits in production depend on workload reuse, source churn, and operator retention policies. The architecture should be evaluated with complete populations and independently inspectable artifacts rather than selected successes.

## 11. Conclusion

Stateful swarms treat investigation as the construction and revision of evidence-backed state. Targets define remaining work, claims preserve provenance and derivation, bridge measurements expose unreconciled relationships, and defeasible closure keeps decisions responsive to new evidence.

The result is an architecture that can be audited between input and output. Its value lies in making reasoning state measurable and revisable across sources, targets, deliverables, and sessions. The public implementation pairs this coordination layer with dynamic MCP corpus adapters and a standalone six-tool Blackboard server while keeping generation isolated from evaluation.

## References

1. Harvey AI. Harvey Legal Agent Benchmark. https://github.com/harveyai/harvey-labs
2. Legal Benchmarks. DELTA. https://github.com/legalbenchmarks/delta
3. Latent-Space Reasoning. https://github.com/dl1683/Latent-Space-Reasoning
4. Blackboard MCP package and API reference. https://github.com/dl1683/irys-stateful-swarms/tree/master/packages/blackboard-mcp
