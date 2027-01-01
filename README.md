# irys — stateful swarms

**General-purpose investigation loops with persistent evidence, measurable convergence, and auditable deliverables.**

[Install Blackboard MCP (npm)](docs/MCP_SETUP.md) · [Contributing & Eval Logs](CONTRIBUTING.md) · [Open an Eval Log Issue](https://github.com/dl1683/irys-stateful-swarms/issues/new?template=eval-log.yml) · [Pair with Latent Atlas](https://github.com/dl1683/Latent-Space-Reasoning) · [Architecture](docs/ARCHITECTURE.md)

irys coordinates model callers through one unified loop. It turns a task instruction into targets, builds a provenance-backed blackboard, measures unresolved work, and dispatches bounded actions until the remaining uncertainty is explicit. The architecture is domain-agnostic and does not require fine-tuning or task-specific scaffolding.

> **Using an AI coding tool (Claude Code, Codex CLI, Cursor, OpenCode)? Start here:**
>
> 1. **Install [`@iqidis/blackboard-mcp@latest`](https://www.npmjs.com/package/@iqidis/blackboard-mcp) from npm** (`v1.3.1+`) — or just clone this repo (`.mcp.json` and `CLAUDE.md` auto-wire it for you):
>    ```bash
>    claude mcp add blackboard -- npx -y @iqidis/blackboard-mcp@latest
>    ```
>    See [docs/MCP_SETUP.md](docs/MCP_SETUP.md) for Codex CLI, Cursor, OpenCode, and generic stdio configs.
> 2. **For best results, also install [Latent Atlas](https://github.com/dl1683/Latent-Space-Reasoning/blob/research-review/docs/MCP_SETUP.md)** so your agent combines global multimodal corpus perception with persistent Blackboard grounding and drift tracking.
> 3. **Test before-and-after across multiple real projects** (multi-session handoffs, cross-document reviews, evolving files) and share sanitized results in your own [**`Eval log: <your-handle>` issue**](https://github.com/dl1683/irys-stateful-swarms/issues/new?template=eval-log.yml). See [CONTRIBUTING.md](CONTRIBUTING.md).

> **Scope**
>
> - **This repository** owns investigation control, cross-silo reconciliation, defeasible closure, evaluation rails, and deliverable synthesis.
> - **[Latent-Space Reasoning](https://github.com/dl1683/Latent-Space-Reasoning)** owns multimodal corpus indexing, live file watching, change invalidation, and latent corpus views through Latent Atlas.
> - The two systems pair through MCP without duplicating each other's indexing or coordination logic.

## More measurement, less guidance

A long prompt cannot prove that an investigation is complete. irys instead measures the state of the work:

- **Targets** record the questions that remain open and the claims used to close them.
- **Claims** retain source provenance, normalized anchors, support links, and derivation history.
- **Constraints** preserve exact instruction clauses that the result must satisfy.
- **Bridge measurements** find related claims that have not been reconciled across sources or targets.
- **Receipts and snapshots** expose what was read, derived, verified, reopened, and written.

The controller uses those measurements to select the next action. Closure is defeasible: failed verification or supersession can invalidate a claim, reopen dependent targets, and propagate through derived conclusions.

See [the architecture guide](docs/ARCHITECTURE.md) for the complete state model and execution flow.

## Public benchmark snapshots

These are reproducible system results, not claims about a particular model. Every task starts with an empty investigation board.

| Benchmark | Scope | Result |
| --- | --- | --- |
| [Harvey LAB](https://github.com/harveyai/harvey-labs) | 2,010 tasks across 27 practice areas | **32.5% strict all-pass**, 91.44% criteria macro, 62.7% of tasks at 95%+ |
| [DELTA](https://github.com/legalbenchmarks/delta) | 15 research tasks and 273 criteria | **78.8% criteria met**, 86.3% citation accuracy |

The complete published outputs are available in [GitHub Releases](https://github.com/dl1683/irys-stateful-swarms/releases) for independent scoring. Public-set and private-holdout results are not interchangeable.

## Setup

Requires Python 3.12 or 3.13.

```bash
git clone https://github.com/dl1683/irys-stateful-swarms.git
cd irys-stateful-swarms
pip install -e .
```

Configure a worker caller with either CLI options or environment variables. The optional smart caller handles control and synthesis; without it, the worker caller handles both.

```bash
export IRYS_WORKER_MODEL="provider:model"
export IRYS_SMART_MODEL="provider:model"
export IRYS_JUDGE_MODEL="provider:model"
```

Replace these values with model specs supported by your chosen official provider API, and configure that provider's standard authentication environment. You can also use a supported completion-only CLI-login caller. No production routing configuration is embedded in the documentation or required by the architecture.

## CLI quickstart

Ask a question over a file or directory:

```bash
irys ask "Compare the agreements and identify material deviations" \
  --docs ./documents \
  --output ./irys-output \
  --format text
```

Run a task directory containing `task.json` and its source documents:

```bash
irys run ./task-directory --output ./results
```

Run a complete manifest, score every completed task, or use an evaluation adapter:

```bash
irys regress ./manifest.json --output ./results --concurrency 4
irys score ./results --manifest ./manifest.json --concurrency 4 --judge-model "provider:model"
irys eval local --root ./evaluation-root --output ./eval-results --score --judge-model "provider:model"
```

The evaluation adapter names are `local`, `harvey`, `delta`, `drb1`, and `drb2`. Generation receives only task inputs; judge-only criteria stay behind the adapter boundary.

Cross-silo reconciliation is enabled by default. Set `IRYS_UTILITIES=none` or pass `--utilities none` to `ask` or `run` to disable it. Receipts still measure and report outstanding bridges as `bridges_unlinked` when reconciliation is disabled. Utility flags only toggle their own signals: they never enable web search or authorize additional MCP servers.

### Output layout

A direct loop run writes internal artifacts beneath `loop/`. Task runners keep final deliverables under `output/` and internal state under `state/loop/`. Board snapshots, events, `receipt.json`, and `receipt.md` therefore cannot collide with deliverables that use the same filenames.

## Pair with Latent Atlas

Install [Latent-Space Reasoning](https://github.com/dl1683/Latent-Space-Reasoning) separately when you need multimodal indexing, corpus-wide navigation, or live change tracking. irys connects dynamically through `MCPStdioClient`; no static MCP SDK import is required.

`LatentAtlasSession` starts or attaches to an Atlas stdio server for one corpus. Set `IRYS_ATLAS_REPO` when the companion checkout is not already importable, or set `IRYS_ATLAS_CMD` to an explicit server command. Atlas pointers and generation cursors can be recorded on Blackboard MCP boards so later checks can detect stale corpus state.

The separation is deliberate: Atlas supplies corpus perception and source pointers; irys supplies investigation state, reconciliation, closure, and synthesis.

## Blackboard MCP v1.3.1

[`@iqidis/blackboard-mcp`](https://www.npmjs.com/package/@iqidis/blackboard-mcp) is a standalone local server for event-sourced investigation boards. It makes no model calls and exposes exactly six tools:

| Tool | Purpose |
| --- | --- |
| `bb_open` | Create, reopen, update Atlas cursor metadata, or list boards |
| `bb_record` | Append typed records (with automatic local `file_sha256` pinning) or apply lifecycle events |
| `bb_links` | Measure unlinked anchors, disputes, reopened decisions, orphan assertions, and unconsumed assertions |
| `bb_check` | Read-only audit of verbatim quote grounding, transitive `closure_basis` support, constraints, hypotheses, lifecycle collisions, and file-hash drift |
| `bb_packet` | Read an immutable full or dependency-closed snapshot |
| `bb_export` | Write escaped interactive HTML and revision receipts |

Install from npm (Claude Code):

```bash
claude mcp add blackboard -- npx -y @iqidis/blackboard-mcp@latest
```

Or use this stdio configuration in any MCP client:

```json
{
  "mcpServers": {
    "blackboard": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@iqidis/blackboard-mcp@latest"]
    }
  }
}
```

For best results, pair Blackboard MCP with [**Latent Atlas**](https://github.com/dl1683/Latent-Space-Reasoning) (`dl1683/Latent-Space-Reasoning`).

See the [**MCP setup & before-and-after evaluation guide**](docs/MCP_SETUP.md), [**contributing guide**](CONTRIBUTING.md), [package README](packages/blackboard-mcp/README.md), and [Claude Code plugin guide](packages/blackboard-mcp/claude-plugin/README.md).

## Testing & contributing

If you use an AI coding tool (Claude Code, Codex CLI, Cursor, OpenCode, or any MCP client), the highest-value way to help right now is to install `@iqidis/blackboard-mcp@latest` from npm, test it before-and-after across multiple real projects (especially multi-session handoffs, cross-document reviews, and evolving files), and share sanitized results in your own [**`Eval log` issue**](https://github.com/dl1683/irys-stateful-swarms/issues/new?template=eval-log.yml). Read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/MCP_SETUP.md](docs/MCP_SETUP.md) first.

## Worked examples

Each example includes final deliverables and inspectable board state. Scores are evaluation outcomes for the published artifact, not routing or provider claims.

| Example | What it demonstrates | Score |
| --- | --- | ---: |
| [`compare-credit-agreement-to-commitment-letter/`](examples/compare-credit-agreement-to-commitment-letter/) | Cross-document deviation analysis | 40/40 |
| [`draft-safe-agreement/`](examples/draft-safe-agreement/) | Multi-deliverable drafting | 69/69 |
| [`extract-transaction-entity-details/`](examples/extract-transaction-entity-details/) | Auditable near-miss analysis | 80/85 |
| [`extract-lien-and-debt-information/`](examples/extract-lien-and-debt-information/) | Entity and obligation extraction | 54/59 |
| [`compare-merger-remedies/`](examples/compare-merger-remedies/) | Multi-jurisdiction comparison | 56/61 |
| [`datadog-strategic-analysis/`](examples/datadog-strategic-analysis/) | Domain transfer to public financial filings | Qualitative example |

Interactive Blackboard exports are available under [`demo/blackboard-exports/`](demo/blackboard-exports/). The [white paper](whitepaper.pdf) discusses the design principles and measurement model.

## Related projects

- [Latent-Space Reasoning](https://github.com/dl1683/Latent-Space-Reasoning): multimodal corpus indexing and latent corpus views.
- [Fractal Embeddings](https://github.com/dl1683/moonshot-fractal-embeddings): hierarchical representation geometry.
- [CTI Universal Law](https://github.com/dl1683/moonshot-cti-universal-law): representation-quality measurement.
- [MapU](https://github.com/dl1683/MapU): persistent, provenance-backed knowledge memory.

## License and contact

MIT. For evaluation collaborations, contact [devansh@iqidis.ai](mailto:devansh@iqidis.ai).
