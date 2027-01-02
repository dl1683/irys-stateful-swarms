# Blackboard MCP 1.3.1

A local, event-sourced MCP server for typed records, provenance, dependency tracking, and revisioned exports. It makes no model or API calls.

- npm: [`@iqidis/blackboard-mcp`](https://www.npmjs.com/package/@iqidis/blackboard-mcp)
- Source: [`dl1683/irys-stateful-swarms`](https://github.com/dl1683/irys-stateful-swarms)
- Setup & before-and-after evaluation guide: [docs/MCP_SETUP.md](../../docs/MCP_SETUP.md) · [SETUP.md](SETUP.md)
- Contributing & Eval logs: [CONTRIBUTING.md](../../CONTRIBUTING.md)
- Recommended companion MCP: [Latent Atlas (`dl1683/Latent-Space-Reasoning`)](https://github.com/dl1683/Latent-Space-Reasoning)
- Claude Code plugin: [claude-plugin/README.md](claude-plugin/README.md)

## Install and register (from npm)

```bash
claude mcp add blackboard -- npx -y @iqidis/blackboard-mcp@latest
```

Or register the package as a stdio server:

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
| `update_atlas` | boolean | Optional; `true` records new `atlas` metadata on an existing board |
| `idempotency_key` | string | Required with `update_atlas`; otherwise ignored |

Opening returns `constraint_entries` (each constraint with its positional ID) and the IDs of `open_questions`, `handoffs`, `unresolved_challenges`, and `reopened_decisions`. Reopening an existing board never changes it; supplied creation fields are ignored.

To record that a new corpus cursor has been audited, opt in explicitly:

```json
{
  "id": "investigation",
  "update_atlas": true,
  "idempotency_key": "atlas-audit-1",
  "atlas": { "corpus_dir": "corpus", "gen_cursor": "42" }
}
```

This appends an event and changes only the atlas metadata; the response adds `event_id` and `deduped`. The board must exist, creation fields and list mode are rejected, and a `corpus_dir` that differs from a recorded one fails with `atlas_corpus_mismatch`. Cursors are opaque strings. Updating one never clears source drift or changes a record.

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
| `provenance` | object | `source_id`, `quote`, `atlas_ptr`, `verification_status`, `file_sha256`, and `locator` |
| `closure_basis` | string[] | Authoritative premise record IDs supporting a claim, resolution, or decision (measured transitively by `bb_check` and DecisionGuard) |
| `evidence_refs` | string[] | Supporting evidence references |
| `links` | `{ target_id, kind? }[]` | Explicit record dependencies |
| `constraint_ids` | string[] | Positional IDs from `bb_open` such as `constraint_1` (preferred), or exact text |

`verification_status` is the agent's own declaration: `verified`, `failed`, or `unknown`. `bb_check` measures grounding separately.

`source_id` is a path relative to the corpus, or an external `http(s)://`, `doi:`, `urn:`, or `arxiv:` identifier. External citations are never fetched: with `verification_status: "verified"` they count as declared.

Two optional fields pin a source more precisely. Both require a `source_id`:

- `file_sha256`: the SHA-256 of a local corpus file's bytes, as 64 hexadecimal characters. It works for any file type and lets `bb_check` detect later changes. When omitted on a local corpus source with a quote, `atlas_ptr`, non-verified status, or a binary/over-limit source with a `locator`, the server automatically computes and pins `file_sha256` at write time (returned as `auto_pinned_file_sha256`) while keeping `idempotency_key` retries keyed strictly on the caller's input. It is rejected on external citations.
- `locator`: a position in the source, such as a page or time range. It is stored as given and proves nothing by itself.

`standing` is separate from verification: `established` means verified from a primary source, `derived` means computed or inferred, and `hypothesis` means unconfirmed. Omitted standing stays unclassified.

Close a `question` with `action: "resolve"`. A `handoff` summarizes state at a session boundary; link it to the records needed for continuation with `links` or `closure_basis`, so `bb_packet` includes them.

### `bb_links`

Input: `{ "blackboard_id": "..." }`.

Reports unlinked shared-anchor pairs (normalized case-insensitively, respecting `closure_basis` edges, and surfacing observation-vs-commitment collisions when one record has no `source_id`), active disputes, reopened decisions, orphan assertions, and `unconsumed_assertions` (active observations and claims unreachable backward from active/reopened decisions, open questions, or unresolved challenges) at the current revision.

### `bb_check`

Input: `{ "blackboard_id": "...", "atlas": { "corpus_dir": "...", "gen_cursor": "..." } }`, with `atlas` optional.

Read-only: it writes nothing, takes no lock, and repairs or migrates nothing on disk.

Reports per-record grounding, source drift, distinct-source support by target, constraint mappings, outstanding work, and recorded-versus-provided Atlas cursor state.

Grounding is measured on each call and never stored. Every `evidence` item has a `check_reason` and one of four states:

| `grounding` | Meaning |
| --- | --- |
| `verified` | The server found the quote in the source file (see [quote matching](#quote-matching)) |
| `declared` | The agent declared it verified, but the server could not check: no corpus, no quote, an external citation, or a binary, unreadable, or over-10 MiB source |
| `failed` | The source is missing, outside the corpus, or changed since its recorded hash, the quote is not in it, or the agent marked it failed |
| `unknown` | Not declared verified, or missing a source or a quote/pointer |

#### Quote matching

Letter case, words, numbers, and punctuation must match the source. Only typography is folded: whitespace, curly quotes, dash styles, ligatures, accent encoding, soft hyphens, and hyphens at line ends.

A quote must also start and end on a word or number boundary. Otherwise a fragment can state something the source does not: `30 days` occurs inside `130 days`, `$1,250` inside `$1,250,000`, and `enforceable` inside `unenforceable`. Such quotes are `failed` with `check_reason: "quote_splits_word_or_number"`; a quote that does not occur at all is `quote_mismatch`. Chinese, Japanese, Korean, Thai, Lao, Khmer, and Burmese text has no such boundary check.

A verified quote can still mislead: `terminate without cause` is found in `may not terminate without cause`.

The corpus is the board's `atlas.corpus_dir`, or `BLACKBOARD_CORPUS_DIR` when the board has none. A local `source_id` must be a file path relative to it, without `..`. The `atlas` input is only compared with the recorded cursor; it does not select the corpus.

`grounding_status` summarizes the assertions that are not withdrawn or resolved, using the first state that applies:

| `grounding_status` | Meaning |
| --- | --- |
| `failed` | Any assertion failed |
| `unknown` | There are no assertions, or at least one is listed in `ungrounded_record_ids` |
| `declared` | Any assertion is only declared |
| `supported` | At least one unknown assertion, each resting on a sound basis; the rest are verified |
| `verified` | Every assertion is verified |

A basis is sound when following `closure_basis` always ends at active grounded records (`file_quote_verified` for verified-only `"supported"`, or mixed with `"declared"` leaves for aggregate `"declared"`). Direct verified/declared grounding is measured separately from epistemic `standing` (isolated `hypothesis` records live in `open_hypotheses` and active decisions resting on them are flagged in `decisions_with_hypothesis_basis`). Cycles, missing references, and failed, disputed, or withdrawn leaves break the basis. `links` are navigation and never count as support.

- `supported_by_verified`: unknown assertions resting strictly on `file_quote_verified` leaves. Their own `grounding` stays `unknown`: a verified quote does not prove an inference drawn from it.
- `ungrounded_record_ids`: other unknown assertions (excluding isolated unquoted hypotheses), plus any disputed/reopened assertions or records with broken `closure_basis`.

`distinct_verified_sources` and `verified_source_ids` contain only server-verified sources; `distinct_declared_sources` and `declared_source_ids` list the unchecked ones.

Records with a `file_sha256` also get a `file_check` in their `evidence` item: `file_status` is `matched`, `changed`, `missing`, or `unchecked`, with the `actual_sha256` when it was measured. Files up to 512 MiB are hashed, at most once per call. A matching hash without a verifiable quote is `declared` (`file_hash_matched`): it proves the file is the same, not that the claim is right.

- `stale_records`: active/open records (`status` not `resolved` or `withdrawn`) whose recorded hash no longer matches, or whose hashed file is missing.
- `historical_stale_records`: closed (`resolved` or `withdrawn`) records whose recorded hash no longer matches or whose file is missing, preserved for auditability without cluttering active `stale_records`.
- `stale_reopen_candidates`: active decisions resting on any stale record (active or closed), directly or through `closure_basis`. They are advisory; `reopened_decisions` still lists only decisions that were actually reopened.

It also reports:

- `constraints`: each board constraint with both `record_ids` (all matching records) and `active_record_ids` (active non-coordination, non-hypothesis records), plus top-level `uncovered_constraint_ids`.
- `unmatched_constraint_ids`: constraint references that match no constraint on the board, on records of any status.
- `open_hypotheses`: active non-coordination records with `standing: "hypothesis"`.
- `lifecycle_collisions`: read-time hygiene flags for `superseded_active_records`, `competing_decisions`, and `prior_active_handoffs`.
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
