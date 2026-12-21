# Live Witness: memory where each fact can check itself

Blackboard MCP makes agents better by letting them build on what earlier
sessions learned. It also makes them confidently wrong when the world changes
underneath that memory. Stateful Codex's own results ledger records it: after an
external status change, the memory-equipped agent got 0/10 first answers right
against 7.5/10 for an ordinary thread (SC-EVAL-034).

Research on agent memory (truth maintenance, cascading invalidation, STALE,
PACMI) mostly assumes the change announces itself: someone writes a new fact,
and the system works out what it breaks. The harder case is silent drift. A
file is edited, a statute is amended, a web page changes, and no stored memory
can notice.

Live Witness closes that gap inside Blackboard MCP, with zero model calls.

## The three ideas

### 1. Every fact carries a witness

A witness is a cheap check that the fact still holds:

| Kind | Checks | Attached |
|---|---|---|
| `source` | The evidence quote is still in the registered document | Automatically, for any entry with `source.evidence` |
| `file` | A file in the project still contains `expect` (or still has the same hash) | By the agent |
| `url` | A web page still contains `expect` (or its visible text has the same hash) | By the agent |

A witness has one of four states: `holds`, `broken`, `unreachable`, `unchecked`.
`unreachable` never invalidates anything: a network failure is not evidence
that a fact changed.

### 2. Verify only what the answer rests on

Before `bb_synthesis` answers, it takes the conclusions the answer will cite,
walks their lineage back to the facts underneath, and checks only those
witnesses. A blackboard with 400 witnessed facts and an answer resting on 9 of
them costs 9 checks, not 400. Each result is cached for `max_age_seconds`.

### 3. Lineage the agent doesn't have to write

The repo's own `FAILURE_ANALYSIS.md` found `supports_entries` empty in 100% of
entries: agents don't link findings, so a dependency graph built only from
agent links has nothing to propagate. Live Witness infers lineage itself, at
write time, at no cost:

- **Explicit:** `supports_entries` (A backs B) and the new `derived_from`
  (this entry rests on those).
- **Mentioned:** an entry whose text cites another entry's ID (`based on e3`).
- **Anchored:** an analysis or calculation that reuses a distinctive anchor
  from an earlier fact: a number with units, money, a percentage, a section
  number, a code identifier or a quoted term. Anchors shared by more than a few
  entries are ignored as too common to mean anything.

Inferred links are kept apart from explicit ones (`inferred_from`), so the
blast radius can show "rests on" and "probably rests on" differently.

## When a witness breaks

1. The fact becomes `stale`.
2. The change ripples down its lineage: every conclusion that rested on it
   becomes `at_risk` and records which fact it lost.
3. One `reverification` signal opens per broken fact, listing the blast radius.
   It is `critical` when any at-risk conclusion would otherwise have been cited
   in the answer, so `bb_convergence` blocks until it is dealt with.
4. `bb_synthesis` leaves stale and at-risk entries out of must-include evidence
   and lists them under their own heading, with what changed.

Superseding or retracting an entry now ripples the same way. Before, the old
entry was marked superseded and everything built on it stayed active.

Re-registering a document with the same name now updates it in place and
re-checks every `source` witness on it, instead of creating a second copy.

## Tools

| Tool | What it does |
|---|---|
| `bb_add_entries` | Accepts `witness` and `derived_from` on each entry |
| `bb_witness` | Attach or replace a witness on existing entries |
| `bb_verify` | Run witnesses: `scope` is `answer` (default), `all`, or a list of entry IDs |
| `bb_impact` | Read-only: if this entry were false, what breaks? |
| `bb_reaffirm` | Settle at-risk entries: `holds` restores them, `retract` retracts them and ripples on |
| `bb_synthesis` | Verifies the answer's witnesses first (`verify: false` to skip) |

Blackboards without witnesses behave exactly as before.

## Out of scope for now

- Running shell commands as witnesses: an MCP server executing arbitrary
  commands is a security risk.
- LLM-judged witnesses ("does this page still say roughly X?"). Possible later
  behind an opt-in, but it breaks the zero-model-calls property.
