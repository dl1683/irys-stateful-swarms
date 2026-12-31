# Architecture

irys is a measurement-driven investigation engine. The unified implementation lives in `src/loop/`; there is no separate legacy swarm execution path in the public architecture.

The core principle is **more measurement, less guidance**. Models perform semantic work, while deterministic state tracks what has been observed, derived, connected, verified, invalidated, and closed. The controller acts on measured gaps rather than relying on a larger prompt to make the system careful.

## Execution flow

```text
task -> seed targets -> triage sources
     -> [measure board -> choose actions -> execute -> bind -> maintain]*
     -> plan synthesis -> write deliverables -> emit receipt
```

1. **Seed** turns the instruction and source metadata into semantic targets and preserves exact instruction constraints.
2. **Triage** estimates source relevance without materializing every document.
3. **The loop** selects bounded read, analyze, verify, bind, search, tool, and reconcile actions. Execution updates one shared board.
4. **Maintenance** grooms duplicate or stale targets and records why targets close, waive, block, or reopen.
5. **Synthesis** allocates targets to declared deliverables, resolves evidence pointers, and writes the resulting files.
6. **Receipts** preserve stop reason, metrics, board snapshots, and events separately from deliverables.

Requirements come from the instruction and source material, never from scorer output or judge-only metadata.

## Board state

The blackboard is an index, not a warehouse. Source text remains in its source or corpus layer; claims point back to it.

### Sources

A source records identity, metadata, read state, and lazy access to its underlying document or web result. Triage can operate before full text enters a model call.

### Claims

A claim can be a direct observation or a derived conclusion. Its important relationships are:

- `support_refs`: evidence used by existing hydration and synthesis paths.
- `derived_from`: claims directly used to derive this claim. Resolved source identities traverse this graph transitively.
- `anchors`: normalized entity, concept, clause, and date strings used for deterministic cross-silo measurement.
- `target_refs`: investigation targets to which the claim is bound.
- provenance and verification state: where the claim came from and whether it remains reliable.

A synthesized claim does not invent a primary source ID. It retains support references and obtains independent source identities through its derivation graph.

### Targets and closure

Targets are questions the investigation must answer. Closing a target records a `closure_basis`: the claims that justify the decision. Closure is therefore a defeasible verdict, not a permanent label.

The board also stores exact instruction `constraints` and canonical `reconciled_pairs`. Constraints are verbatim substrings or clauses from the user's instruction, not paraphrased model guidance.

## Cross-silo linking

Cross-silo linking has three stages:

```text
anchors -> unlinked_bridges -> reconcile
```

### 1. Normalize anchors

Normal and bulk extraction can attach anchors to claims. Ingestion lowercases, strips, removes empty values, and deduplicates them. Snapshot loading applies the same strict validation so persisted state cannot silently weaken the measurement.

### 2. Measure unlinked bridges

`Board.unlinked_bridges(limit)` is deterministic and requires no model call. It examines active claims that have not failed verification and finds pairs that:

- share at least one normalized anchor;
- belong to distinct targets or resolve to distinct source identities;
- are not already present in `reconciled_pairs`; and
- do not directly derive from one another.

The method returns a truncated display list and the true total number of unique bridges. The total is measured before applying the display limit, so a receipt cannot underreport remaining work.

### 3. Reconcile valid pairs

The `reconcile` action revalidates claim state, shared anchors, and target references before committing. A model call receives full claim text and provenance. A valid synthesis records `derived_from`, preserves `support_refs`, and resolves source IDs transitively.

Only a valid, non-duplicate reconciliation marks the canonical pair as reconciled. Failed, malformed, or duplicate-only responses leave the bridge measurable.

The `cross_silo` utility controls this signal. `LoopConfig.enabled_utilities`, `IRYS_UTILITIES`, and `--utilities` can disable it; CLI values override the environment and `none` yields an empty set. Utility selection never grants web access or expands the operator's MCP allowlist.

## Centralized invalidation

Verification failure (`verified=False`) and supersession (`status="superseded"`) use one invalidation path.

When a claim is invalidated, the engine:

1. finds closed targets whose `closure_basis` references it;
2. reopens those targets through the normal target-resolution API;
3. preserves the prior closure basis in the event log; and
4. propagates invalidation through dependent `derived_from` claims, including reopening targets that relied on those conclusions.

This keeps closure consistent with the evidence currently available instead of requiring a separate repair convention for each lifecycle event.

## Synthesis and artifact boundaries

Synthesis consumes targets and their evidence packets after the investigation loop. It can render one target differently across multiple declared deliverables while retaining the same provenance chain.

Internal loop artifacts always live below `output_dir / "loop"` in a direct run. Task runners place that state beneath `state/loop/` and reserve `output/` for deliverables. Board snapshots, events, and receipt files therefore cannot overwrite a deliverable named `receipt.json` or `receipt.md`.

## Dynamic MCP and Latent Atlas

### `MCPStdioClient`

`src/mcp_client.py` implements MCP over newline-delimited JSON-RPC 2.0 on stdio. It dynamically discovers tools and serializes calls to each server process. The client manages initialization, timeouts, malformed frames, and process-tree shutdown without a static MCP SDK import.

The operator supplies the executable and allowlist. Tool availability does not itself authorize a new server or capability.

### `LatentAtlasSession`

`LatentAtlasSession` specializes the same client for [Latent-Space Reasoning](https://github.com/dl1683/Latent-Space-Reasoning). It starts or attaches to an Atlas server for one corpus, keeps corpus and index directories separate, and distinguishes owned daemons from shared ones.

This is the pairing boundary:

- **Atlas** owns multimodal indexing, source pointers, file watching, and corpus generation cursors.
- **irys** owns targets, claims, reconciliation, invalidation, closure, and synthesis.

Blackboard MCP records can carry `atlas_ptr` provenance. Boards can also record an Atlas corpus and generation cursor so `bb_check` can compare the recorded state with a later cursor.

## Blackboard MCP v1.0

The standalone package in `packages/blackboard-mcp/` exposes exactly six tools:

| Tool | Contract |
| --- | --- |
| `bb_open` | Open or create a stable board, or list existing boards |
| `bb_record` | Create typed records and apply challenge, withdrawal, dispute, or resolution events |
| `bb_links` | Report unlinked shared anchors, disputes, reopened decisions, and orphan assertions |
| `bb_check` | Report grounding, verified distinct-source support, constraints, challenges, and Atlas cursor state |
| `bb_packet` | Return an immutable full or dependency-closed snapshot at one revision |
| `bb_export` | Write escaped interactive HTML plus Markdown and JSON receipts |

Boards are event-sourced under `.blackboard/<id>/`. Atomic state replacement, idempotency keys, dependency validation, and revisioned exports make the standalone server useful independently of the Python loop.

See the [package API reference](../packages/blackboard-mcp/README.md) and [setup guide](../packages/blackboard-mcp/SETUP.md).

## Model callers

All semantic callers implement the same completion interface.

- **Official API callers** use provider SDKs and explicit provider authentication. Model selection is configuration, not an architectural assumption.
- **CLI-login callers** reduce supported vendor CLIs to completion-only interfaces. Calls run in an empty directory with a restricted environment. The caller checks the installed CLI's isolation behavior, rejects action-bearing responses, and does not forward API keys or read CLI credentials.

CLI-login callers do not claim token-limit, temperature, or usage-accounting capabilities that the underlying interface cannot enforce.

## Evaluation rail

`EvalAdapter` separates benchmark I/O from the investigation engine:

```text
load_tasks -> EvalTask(generation, judge_data)
run_task   -> unified loop and deliverables
score_task -> adapter-specific scorer using judge_data
```

Built-in adapters cover local tasks, Harvey LAB, DELTA, and two DeepResearch layouts. An adapter constructs a generation `Task` from public task inputs and keeps criteria or rubrics in `judge_data`. Generation never receives scorer output, match criteria, gold answers, or evaluator-only identifiers.

The same rail supports `irys eval`, complete-batch checks, independent scoring, and regression runs without changing `src/loop/`.

## Operational invariants

- No caps on source text are used to make a task artificially easier.
- No domain or benchmark taxonomy is required by the loop.
- No utility flag expands permissions.
- No closure survives invalidation of its supporting evidence without reopening.
- No internal receipt can collide with a declared deliverable.
- No scorer-only information enters generation.
