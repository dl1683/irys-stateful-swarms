# Set up the Blackboard MCP server

Blackboard MCP ([`@iqidis/blackboard-mcp`](https://www.npmjs.com/package/@iqidis/blackboard-mcp)) gives any MCP-compatible AI coding tool six local, deterministic tools for persistent investigation state, server-verified grounding, transitive dependency tracking, drift detection, and auditable exports: `bb_open`, `bb_record`, `bb_links`, `bb_check`, `bb_packet`, and `bb_export`.

It runs 100% locally on Node.js 18+ and makes **zero outbound model or API calls**.

## Privacy

Blackboard MCP stores boards locally under `.blackboard/` and never sends data to an external service.

Your AI coding client is separate: a hosted model provider receives the prompts, tool outputs, and file excerpts that your agent sends it, just as it receives files your agent reads directly. Keep `.blackboard/` out of Git.

---

## 1. Install from npm (recommended)

Requires **Node.js 18 or later**. Always install or invoke the latest published npm release (`@iqidis/blackboard-mcp@latest`, version `1.3.1+`):

```bash
npm view @iqidis/blackboard-mcp version
```

Confirm the reported version is **`1.3.1` or newer** before running evaluations so you are not testing an older release.

### Claude Code

```bash
claude mcp add blackboard -- npx -y @iqidis/blackboard-mcp@latest
```

To verify it is registered:

```bash
claude mcp list
```

### Codex CLI

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.blackboard]
command = "npx"
args = ["-y", "@iqidis/blackboard-mcp@latest"]
```

### Cursor

Add this to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "blackboard": {
      "command": "npx",
      "args": ["-y", "@iqidis/blackboard-mcp@latest"]
    }
  }
}
```

### OpenCode

Add `blackboard` under `mcp` in your `opencode.json`:

```json
{
  "mcp": {
    "blackboard": {
      "type": "local",
      "command": ["npx", "-y", "@iqidis/blackboard-mcp@latest"],
      "enabled": true
    }
  }
}
```

### Any other stdio MCP client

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

If you prefer a global install instead of `npx` on every startup:

```bash
npm install -g @iqidis/blackboard-mcp@latest
```

Then point your client's `command` to `blackboard-mcp` with no extra arguments.

---

## 2. Recommended companion: pair with Latent Atlas

**For best results, also install [Latent Atlas](https://github.com/dl1683/Latent-Space-Reasoning)** alongside Blackboard MCP:

- **Latent Atlas** (`dl1683/Latent-Space-Reasoning`) gives your agent global multimodal perception over large/changing folders (code, PDFs, Word redlines, Excel workbooks, images, audio, video) and live change cursors (`atlas_map`, `atlas_open`, `atlas_changes`, `atlas_trace`).
- **Blackboard MCP** (`@iqidis/blackboard-mcp`) gives your agent persistent event-sourced investigation memory, verbatim server-side quote verification, transitive `closure_basis` support tracking, automatic file-hash staleness detection, and multi-session handoffs.

Follow the Latent Atlas setup guide here:
**[Latent-Space-Reasoning — `docs/MCP_SETUP.md`](https://github.com/dl1683/Latent-Space-Reasoning/blob/research-review/docs/MCP_SETUP.md)**

Once both MCP servers are connected to your AI coding tool, your agent can record `atlas: { corpus_dir, gen_cursor }` on a board via `bb_open` and track file-level drift across sessions automatically.

---

## 3. Environment & storage locations

By default, Blackboard MCP stores boards under `.blackboard/<board-id>/` inside your workspace:

- `BLACKBOARD_STORAGE_DIR`: explicit directory for board storage (highest priority).
- `BLACKBOARD_PROJECT_DIR` / `CLAUDE_PROJECT_DIR`: project root under which `.blackboard/` is created; falls back to the server's current working directory.
- `BLACKBOARD_CORPUS_DIR`: optional default corpus root used by `bb_check` when verifying `source_id` quotes and `file_sha256` hashes (boards with an `atlas.corpus_dir` use that path first).

Each board directory contains `events.jsonl` (durable append-only history), `state.json` (derived snapshot), and `exports/` (revisioned HTML/Markdown/JSON receipts).

---

## 4. The six tools

No prompt coaching is required — the server exposes six self-describing tools:

| Tool | Purpose |
| --- | --- |
| `bb_open` | Create or reopen a board (`id`, `task`, `constraints`, `tags`, `atlas`), update recorded `atlas` metadata (`update_atlas: true`), or list existing boards (`mode: "list"`). |
| `bb_record` | Append typed records (`claim`, `decision`, `challenge`, `resolution`, `observation`, `question`, `handoff`) with `provenance`, `standing`, `closure_basis`, `links`, and `constraint_ids`, or apply lifecycle actions (`challenge`, `dispute`, `withdraw`, `resolve`). Automatically pins local `file_sha256` at write time when omitted. |
| `bb_links` | Measure unlinked shared-anchor pairs, active disputes, reopened decisions, orphan assertions, and `unconsumed_assertions` not yet connected to a decision, open question, or challenge. |
| `bb_check` | Read-only audit of verbatim quote grounding (`verified \| declared \| failed \| unknown`), transitive `closure_basis` support (`supported_by_verified`), `ungrounded_record_ids`, `open_hypotheses`, `decisions_with_hypothesis_basis`, `lifecycle_collisions`, constraint coverage, and file-hash drift (`stale_records`, `historical_stale_records`, `stale_reopen_candidates`). |
| `bb_packet` | Return an immutable full or dependency-closed filtered snapshot with revision and packet digest. |
| `bb_export` | Write an escaped interactive HTML audit graph plus `receipt.md` and `receipt.json`. |

See [packages/blackboard-mcp/README.md](../packages/blackboard-mcp/README.md) for the full field-by-field contract.

---

## 5. Run a fair before-and-after evaluation (and share your results)

Test whether Blackboard MCP helps on **your own real work** rather than assuming it does.

### Pick tasks where persistent state matters
Single-turn quick Q&A rarely benefits from an investigation board. We recommend testing across **at least 2–3 different projects** on tasks such as:
- **Multi-session handoffs:** start an investigation, audit, or refactor in Session 1, then continue and finish in a fresh Session 2.
- **Cross-document reconciliation:** compare specs, contracts, policies, configs, or financial/research docs where claims across separate files must be linked and checked.
- **Changing / evolving folders:** modify or replace one or more source files between sessions and see whether stale conclusions are caught and reopened.
- **Multi-constraint deliverables:** tasks with 5+ explicit requirements where missing one constraint or grounding an answer on an unverified assumption breaks the result.

### Paired comparison protocol
1. **Write down your grading criteria first:** before running any agent, list the exact facts, contradictions, constraints, or source citations a correct answer must contain.
2. **Arm A — Baseline (Without Blackboard):** run the task in a fresh session using your normal AI coding tool, model, and bare task prompt (no Blackboard MCP connected).
3. **Arm B — Treatment (With Blackboard via npm):** connect `@iqidis/blackboard-mcp@latest`, start from a clean copy of the same project, and run the **exact same bare task prompt** with the same model and budget (no extra coaching telling the agent how to use Blackboard).
4. **Arm C — Optional Combined Stack (Blackboard + Latent Atlas):** if you also installed [Latent Atlas](https://github.com/dl1683/Latent-Space-Reasoning), run the same task with both MCP servers connected and note how they interact.
5. **Measure and record honestly:**
   - **Correctness & grounding:** blind-check answers against your pre-written criteria (did it catch contradictions, maintain constraints, verify quotes, or detect stale files after edits?).
   - **Efficiency:** tokens/cost (if reported), wall time, tool-call counts, and whether Blackboard was adopted organically.
   - **Friction & bugs:** any confusing tool parameters, `bb_check` / `bb_links` false positives, missed stale dependencies, or setup errors.
   - **Report wins, ties, and losses equally.**

### Post to your personal Eval Log issue
Open one issue using the [**Eval log** form](https://github.com/dl1683/irys-stateful-swarms/issues/new?template=eval-log.yml) titled `Eval log: <your-github-handle>`, and post new rounds as comments as you test across projects.

> **Sanitize before posting:** issues are public. Replace private filenames, repo names, paths, and document excerpts with anonymized labels (e.g., `Project A (monorepo)`, `Doc 1 (PDF)`).

---

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `npx` launches an older version | Use `@iqidis/blackboard-mcp@latest` explicitly, or clear npx cache and verify with `npm view @iqidis/blackboard-mcp version`. |
| `node` version error | Install Node.js 18 or newer (`node -v`). |
| `bb_check` reports `no_corpus` or `source_missing` | Pass `atlas: { corpus_dir: "..." }` in `bb_open`, or set `BLACKBOARD_CORPUS_DIR` in your MCP server env. |
| Agent reads `.blackboard/` during grep/search | Set `BLACKBOARD_STORAGE_DIR` to a folder outside the workspace, or add `.blackboard/` to `.gitignore`. |
| Setup or startup error | Open a [MCP setup problem issue](https://github.com/dl1683/irys-stateful-swarms/issues/new?template=mcp-setup-problem.yml) with your Node version, client version, OS, and exact stderr. |

---

## Building from source (only when patching the server)

Regular testers and contributors evaluating the MCP should install from npm above. If you are modifying the MCP server source code itself:

```bash
git clone https://github.com/dl1683/irys-stateful-swarms.git
cd irys-stateful-swarms/packages/blackboard-mcp
npm ci
npm run build
npm test
```
