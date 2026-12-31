# Blackboard MCP 1.0.0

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
| `atlas` | `{ corpus_dir, gen_cursor }` | Optional Atlas identity and cursor |

Use `{ "mode": "list" }` to list boards. There is no separate list tool.

### `bb_record`

Append a typed record or atomically apply a lifecycle event.

| Field | Type | Notes |
| --- | --- | --- |
| `blackboard_id` | string | Required |
| `idempotency_key` | non-empty string | Required |
| `action` | `"create" \| "challenge" \| "withdraw" \| "dispute" \| "resolve"` | Optional; defaults to `create` |
| `record_id` | string | Required for non-create actions |
| `type` | `"claim" \| "decision" \| "challenge" \| "resolution" \| "observation"` | Record type |
| `content` | string | Required for create, challenge, and resolve |
| `target_ids` | string[] | Investigation targets |
| `anchors` | string[] | Normalized link anchors |
| `provenance` | object | `source_id`, `quote`, `atlas_ptr`, and `verification_status` |
| `closure_basis` | string[] | Record IDs supporting a decision |
| `evidence_refs` | string[] | Supporting evidence references |
| `links` | `{ target_id, kind? }[]` | Explicit record dependencies |
| `constraint_ids` | string[] | Constraint identifiers or text |

`verification_status` is `verified`, `failed`, or `unknown`. A quote or pointer without verified provenance remains `unknown`.

### `bb_links`

Input: `{ "blackboard_id": "..." }`.

Reports unlinked shared-anchor pairs, active disputes, reopened decisions, and orphan assertions at the current revision.

### `bb_check`

Input: `{ "blackboard_id": "...", "atlas": { "corpus_dir": "...", "gen_cursor": "..." } }`, with `atlas` optional.

Reports per-record grounding, verified distinct-source support by target, constraint mappings, unresolved challenges, and recorded-versus-provided Atlas cursor state.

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

The server resolves its project directory from `BLACKBOARD_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, or the current working directory, in that order.

## License

MIT

## Optional: party-name check

Set `BLACKBOARD_ENTITY_RESOLUTION=1` to add the read-only `entity_resolution` tool. It compares names taken from `person:`/`party:` anchors, honorific or `Name:` mentions, and an optional `names` argument, and reports likely false splits, pairs that need proof, and false-merge risks. Set `ENTITY_MODEL_URL` to an OpenAI-compatible server to let a model make "same" answers more cautious. Name pairs are sent to that server. Example: `node examples/entity-resolution/trace.mjs` after `npm run build`.
