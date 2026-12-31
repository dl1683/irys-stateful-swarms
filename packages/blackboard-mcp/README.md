# Blackboard MCP 1.1.0

A local, event-sourced MCP server for typed records, provenance, dependency tracking, and revisioned exports. It makes no model or API calls.

- npm: [`@iqidis/blackboard-mcp`](https://www.npmjs.com/package/@iqidis/blackboard-mcp)
- Source: [`dl1683/irys-stateful-swarms`](https://github.com/dl1683/irys-stateful-swarms)
- Setup: [SETUP.md](SETUP.md)
- Claude Code plugin: [claude-plugin/README.md](claude-plugin/README.md)

## Install and register

```bash
claude mcp add blackboard -- npx @iqidis/blackboard-mcp
```

Or register the package as a stdio server:

```json
{
  "mcpServers": {
    "blackboard": {
      "type": "stdio",
      "command": "npx",
      "args": ["@iqidis/blackboard-mcp"]
    }
  }
}
```

## Build and test from source

```bash
git clone https://github.com/dl1683/irys-stateful-swarms.git
cd irys-stateful-swarms/packages/blackboard-mcp
npm ci
npm run build
npm test
```

The build produces `dist/index.js` and the standalone `claude-plugin/server/index.mjs` bundle.

## Exact six-tool API

All tools return JSON text payloads. Errors use structured error objects.

### `bb_open`

Create or reopen a stable board without replacing its state, or list boards.

| Field | Type | Notes |
| --- | --- | --- |
| `mode` | `"open" \| "list"` | Optional; defaults to open behavior |
| `id` | string | Required in open mode |
| `task` | string | Optional task description |
| `constraints` | string[] | Optional exact constraints |
| `tags` | string[] | Optional creation-time labels; trimmed, lowercased, deduplicated |
| `tag` | string | List mode only; exact match on a normalized tag |
| `atlas` | `{ corpus_dir, gen_cursor }` | Optional Atlas identity and cursor |

Opening returns `constraint_entries` (each constraint with its positional ID) and the IDs of `open_questions`, `handoffs`, `unresolved_challenges`, and `reopened_decisions`. Reopening an existing board never changes it; supplied creation fields are ignored.

Use `{ "mode": "list" }` to list boards, newest first, with tags and outstanding-work counts. Boards that cannot be read are listed with an `error`, even under a `tag` filter. There is no separate list tool.

### `bb_record`

Append a typed record or atomically apply a lifecycle event.

| Field | Type | Notes |
| --- | --- | --- |
| `blackboard_id` | string | Required |
| `idempotency_key` | non-empty string | Required |
| `action` | `"create" \| "challenge" \| "withdraw" \| "dispute" \| "resolve"` | Optional; defaults to `create` |
| `record_id` | string | Required for non-create actions |
| `type` | `"claim" \| "decision" \| "challenge" \| "resolution" \| "observation" \| "question" \| "handoff"` | Record type |
| `standing` | `"established" \| "derived" \| "hypothesis"` | Optional epistemic standing |
| `content` | string | Required for create, challenge, and resolve |
| `target_ids` | string[] | Investigation targets |
| `anchors` | string[] | Normalized link anchors |
| `provenance` | object | `source_id`, `quote`, `atlas_ptr`, and `verification_status` |
| `closure_basis` | string[] | Record IDs supporting a decision |
| `evidence_refs` | string[] | Supporting evidence references |
| `links` | `{ target_id, kind? }[]` | Explicit record dependencies |
| `constraint_ids` | string[] | Positional IDs from `bb_open` such as `constraint_1` (preferred), or exact text |

`verification_status` is the agent's own declaration: `verified`, `failed`, or `unknown`. `bb_check` measures grounding separately.

`standing` is separate from verification: `established` means verified from a primary source, `derived` means computed or inferred, and `hypothesis` means unconfirmed. Omitted standing stays unclassified.

Close a `question` with `action: "resolve"`. A `handoff` summarizes state at a session boundary; link it to the records needed for continuation with `links` or `closure_basis`, so `bb_packet` includes them.

### `bb_links`

Input: `{ "blackboard_id": "..." }`.

Reports unlinked shared-anchor pairs, active disputes, reopened decisions, and orphan assertions at the current revision.

### `bb_check`

Input: `{ "blackboard_id": "...", "atlas": { "corpus_dir": "...", "gen_cursor": "..." } }`, with `atlas` optional.

Reports per-record grounding, distinct-source support by target, constraint mappings, outstanding work, and recorded-versus-provided Atlas cursor state.

Grounding is measured on each call and never stored. Every `evidence` item has a `check_reason` and one of four states:

| `grounding` | Meaning |
| --- | --- |
| `verified` | The server found the quote in the source file, ignoring whitespace differences |
| `declared` | The agent declared it verified, but the server could not check: no corpus, no quote, or a binary, unreadable, or over-10 MiB source |
| `failed` | The source is missing or outside the corpus, the quote is not in it, or the agent marked it failed |
| `unknown` | Not declared verified, or missing a source or a quote/pointer |

The corpus is the board's `atlas.corpus_dir`, or `BLACKBOARD_CORPUS_DIR` when the board has none. `source_id` must be a file path relative to it, without `..`. The `atlas` input is only compared with the recorded cursor; it does not select the corpus.

`grounding_status` is the weakest state present, in the order `failed`, `unknown`, `declared`, `verified`. `distinct_verified_sources` and `verified_source_ids` contain only server-verified sources; `distinct_declared_sources` and `declared_source_ids` list the unchecked ones.

It also reports:

- `unmatched_constraint_ids`: constraint references that match no constraint on the board, on records of any status.
- `by_standing`: active records grouped by standing.
- `decisions_with_hypothesis_basis`: active decisions that depend on an active hypothesis, directly or transitively, through `closure_basis`.

Questions and handoffs appear in per-record `evidence` but never affect aggregate grounding, source, or target support. Resolving a question creates a `resolution` record, which does count.

### `bb_packet`

Input: `{ "blackboard_id": "...", "record_ids": ["..."] }`, with `record_ids` optional.

Returns a full immutable snapshot or a dependency-closed filtered snapshot, its revision, and a packet digest.

### `bb_export`

Input: `{ "blackboard_id": "...", "filename": "board.html" }`, with `filename` optional.

Writes escaped interactive HTML, `receipt.md`, and `receipt.json` beneath the board's `exports/` directory. Filenames must be simple `.html` names without traversal.

## Persistence

Each board lives under `.blackboard/<id>/` and contains:

- `events.jsonl`: durable event history with unique event IDs, monotonic revisions, and idempotency keys.
- `state.json`: an atomically replaced v3 snapshot derived from event history.
- `exports/`: revisioned HTML and receipt files.

Writers hold `.lock` across the complete read-modify-write transaction. Recovery replays valid events, discards a malformed trailing partial event, and migrates legacy snapshots. Withdrawing or disputing a record in a decision's `closure_basis` atomically reopens that decision and records the triggering event ID.

`BLACKBOARD_STORAGE_DIR` sets the board directory directly. Otherwise the server uses `.blackboard/` under `BLACKBOARD_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, or the current working directory, in that order.

`BLACKBOARD_CORPUS_DIR` sets the default corpus for `bb_check` grounding. Relative corpus paths resolve against the server's working directory.

## License

MIT
