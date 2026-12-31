# Blackboard MCP 1.0.0

A local, event-sourced MCP server for typed records, provenance, dependency tracking, and revisioned exports. It makes no model or API calls.

## Build and test

```sh
npm ci
npm run build
npm test
```

The build produces `dist/index.js` and the standalone `claude-plugin/server/index.mjs` bundle.

## MCP registration

```json
{
  "mcpServers": {
    "blackboard": {
      "type": "stdio",
      "command": "node",
      "args": ["./packages/blackboard-mcp/dist/index.js"]
    }
  }
}
```

## Tools

| Tool | Measurement or mutation |
| --- | --- |
| `bb_open` | Create or reopen a stable board ID without replacing its state; list boards |
| `bb_record` | Append typed records or apply challenge, withdrawal, dispute, and resolution events |
| `bb_links` | Report unlinked shared anchors, active disputes, reopened decisions, and orphan assertions |
| `bb_check` | Report grounding, verified distinct-source support, constraint mappings, challenges, and Atlas cursor state |
| `bb_packet` | Return a full or dependency-closed immutable snapshot at one revision |
| `bb_export` | Write escaped interactive HTML, `receipt.md`, and `receipt.json` under the board's `exports/` directory |

Records use `claim`, `decision`, `challenge`, `resolution`, or `observation`. Provenance grounding is `verified`, `failed`, or `unknown`. A quote or pointer without verified provenance remains `unknown`.

## Persistence

Each board lives under `.blackboard/<id>/` and contains:

- `events.jsonl`: durable event history with unique event IDs, monotonic revisions, and idempotency keys.
- `state.json`: an atomically replaced v3 snapshot derived from the event history.
- `exports/`: revisioned HTML and receipt files.

Writers hold `.lock` across the complete read-modify-write transaction. Recovery replays valid events, discards a malformed trailing partial event, and migrates legacy v1/v2 snapshots. Withdrawing or disputing a decision's `closure_basis` record atomically reopens that decision and records the triggering event ID.

## License

MIT
