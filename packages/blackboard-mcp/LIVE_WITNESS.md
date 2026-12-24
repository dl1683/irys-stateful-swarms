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

Every witness also **pins the source lines that carry what the entry states**:
the lines holding its numbers, money, percentages, sections and identifiers, as
they read when it was recorded. Each pinned line must still be there. This
matters because agents write weak `expect` text. In the real-agent eval one
agent recorded "new_checkout live at 100%, saved_cards at 50%, dark_mode off"
with `expect` pinned only to the dark_mode line; another used
`expect: "Office furniture"` for a 12% GST rate. Pins catch both. HTML is read
one block or table row per line, so a rate changing in one row of a table
breaks only the facts that cite that row.

Since v1.2, pins also cover people's and vendors' names, versions and version
constraints (`>=18`, `v2.8.1`), dates and weekdays, and any line the entry
paraphrases (most of the line's words appear in the entry), so a prose change
like "may use" to "must not use" breaks it. And an entry **watches the project
files it names**: if it says "package.json requires Node >=18" but its witness
points at DEPLOY.md, the lines in package.json that carry its values are watched
too. An entry with no witness at all gets a file witness on the file it names.
When several files share the name, the one beside the witness target wins, else
the one holding clearly more of the entry's values; if that is still a tie,
nothing is watched rather than the wrong file.

Since v1.3, **a witness has to hold the values it guards**. In the held-out
eval, agents pointed witnesses at a local note saying "details are on
rooms.html" instead of the page itself, so the page could change unnoticed. A
witness whose target holds none of the numbers, versions or dates the entry
states is now refused, and the error names the pages and files the note points
to. Names and file names don't count as values, because a pointer note mentions
those too. Formatting doesn't cause a refusal: `$1,200` matches `1200`. Facts
that state no values can still witness a note.

A witness has one of four states: `holds`, `broken`, `unreachable`, `unchecked`.
`unreachable` never invalidates anything: a network failure is not evidence
that a fact changed.

### 2. Reads check themselves, but only what they return

Before `bb_synthesis` answers, it takes the conclusions the answer will cite,
walks their lineage back to the facts underneath, and checks only those
witnesses. A blackboard with 400 witnessed facts and an answer resting on 9 of
them costs 9 checks, not 400. `bb_get_state` and `bb_search` do the same for
the entries they return, so an agent that never calls `bb_synthesis` still
never reads a fact whose witness broke.

File and document checks are local reads and always run. Web pages are cached
for `max_age_seconds`, and only inside the running server: a new session never
trusts a page reading from an earlier one.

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

**The blast-radius view.** In the HTML that `bb_export` writes, a stale fact
gets a red ring and a cross, and each conclusion resting on it gets a dashed
amber ring. When the page opens, and whenever you press `B`, the view replays
the ripple. A thin ring pulses from the broken fact, and a red line travels
along each lineage link, so each dependent turns amber as the line reaches it.
Beside the graph, a card says what broke and why, in the witness's own words.
It also lists every conclusion that rested on the fact, with the link it was
reached through and whether that link was inferred. Lineage links
(`derived_from`, inferred premises) are drawn as solid or dotted lines. The
export uses a light theme. Run `examples/blast_radius_demo.mjs` to build a
demo board.

![Blast radius](docs/blast-radius.jpg)

Superseding or retracting an entry now ripples the same way. Before, the old
entry was marked superseded and everything built on it stayed active.

Re-registering a document with the same name now updates it in place and
re-checks every `source` witness on it, instead of creating a second copy.

## v1.4: values, rules and receipts

A stale flag tells you a fact may be wrong. It doesn't tell you what is right
now. v1.4 closes that gap for the common case, where a source changes a value
and nothing else.

**Values.** A fact names the one value it states: `value: {name, is}`. When its
witness attaches, the line that holds the value is found (digits or words up to
ninety-nine, and "year" vs "years" are both understood). That line is kept as a
pattern with the value cut out. When the witness later breaks, the pattern is
matched against the new source:

- If the line is still there with a different value, and every other line the
  fact pinned is unchanged, the fact is **revised**. Its text and label are
  rewritten with the new value, the old text is kept in `revisions`, and it
  stays active.
- Otherwise it goes stale as before. A line that is gone, a value that appears
  twice, or another pinned line that changed all count as more than a value
  change, and those need a person or an agent.

**Rules.** A conclusion carries its working: `rule: {expr, given, says, name}`.
`expr` is a small expression language (arithmetic, comparisons, and/or/not,
`a ? b : c`, min/max/abs/round/floor/ceil) over named values. It is parsed by
hand, with no `eval`. Its inputs become its lineage automatically. When a value
is revised, every rule downstream runs again, in dependency order:

- Same answer: the conclusion still holds, and nothing resting on it is
  disturbed. This is where precision comes from. A blunt dependency graph would
  flag everything downstream.
- Different answer: the text is rewritten from `says`, and the change carries
  on to rules that use its `name`.
- Entries resting on a revised fact or a changed conclusion, but with no rule
  of their own (advice in plain words), go `at_risk`. They are not rewritten,
  because only an entry with a rule can be worked out again.

Two cases come from real Claude Code runs (see [claude_code_shop](https://github.com/yugesh1111/irys-live-witness/tree/live-witness/packages/blackboard-mcp/examples/claude_code_shop)):

- **A conclusion that quotes its input's source line.** Agents often witness a
  conclusion on the same line its input came from. When that line changes,
  the conclusion's witness breaks, but its rule has already been worked out
  again. If every line the witness lost is one that an input was revised from,
  the rule's stored result matches its current inputs, and the input's new
  line is present, then the witness follows the input to the new line instead
  of marking the conclusion stale. This applies to the witness's own target
  and to any project file it watches.
- **A fixed input that repeats a board value.** An agent may write
  `given: {free_shipping_min: 50}` when the board already states
  `free_shipping_min = 50`. Left fixed, that rule would never re-run. A given
  with the same name and the same value as a board value is linked to that
  value. A given with a different value is kept, as a deliberate what-if.

**Receipts.** `bb_receipt` saves an answer: the question, the answer as given,
and for each cited entry and everything under it, what it said, its value or
rule result, and the exact source lines. `bb_check_receipt` re-runs those
witnesses (which revises values and re-runs rules) and compares statement by
statement. `blackboard-receipt <file>` does the same from a shell, exiting 0 if
the answer holds and 1 if it changed. With `--offline`, or with no blackboard
next to the receipt, it checks the pinned lines in the files and pages directly.

**Memo view.** `bb_export` with `format: "memo"` writes the board as a numbered
memo, grouped as sources, analysis and advice, with a source note beside each
paragraph. After a change, "Now" shows the memo as a redline against what it
said when written, with a change bar beside every paragraph that moved and a
note saying why. `examples/legal_memo_demo.mjs` builds the gratuity example.

What it does not do: rewrite prose. A paragraph of advice that rests on a
changed conclusion is flagged, never reworded by string substitution. Values
are matched within one line of the source; a value that moves to a different
sentence makes the fact stale, not revised.

## v1.6: deadlines and contracts

Contracts put their most expensive facts in dates, and the date that matters is often not
written down: "at least 90 days before the end of the Term" has to be worked out.

- **Dates are values.** `value: {name: "term_end", is: "30 June 2027"}` is held as a date and
  followed like a number. "30 June 2027", "June 30, 2027" and "2027-06-30" are the same date.
  `05/06/2027` could be May or June, so it is refused, not guessed.
- **Rules count with dates.** `term_end - notice_days`, `closing + 120`,
  `add_months(term_end, -6)`, `sent <= last_day`, and one date minus another for the days
  between. The result is written in the style of the date it came from. Counting is in
  calendar days: weekends, holidays and deemed receipt are not modelled.
- **Word files can be witnessed.** The server reads the text of a `.docx` itself, a paragraph per line,
  with no new dependency. Tracked deletions are left out.
- **Contract drafting is understood.** In "sixty (60) days" the words and the figure are read
  together. If they disagree, the fact goes stale instead of picking one. Several facts can
  come from one clause, and when one of them changes the others still hold.
- **The quoted line is the source.** When `expect` quotes a line that shows the value, other
  lines that only share the number are not pinned. "30 days" for deleting data has nothing
  to do with "30 days" for notice. A line that says the same thing in other words is still pinned.
- **Forgiving about how agents record things.** Real Claude Code sessions did three things the
  scripted tests had not. They read a Word file they could not open, so `bb_add_document` now takes
  a `path` and returns the text. They witnessed the registered copy, which never changes, so a
  registered project file is now watched where it lives on disk. And they typed `60` into the rule
  instead of naming the fact, so a typed number is linked to the one fact that states it.
- **Amendment notes are not changes of fact.** When a recital gains "as amended and restated on
  15 December 2026", facts pinned to it still hold. A changed party or date in the same line is
  still caught.

`examples/contract_deadlines` runs four Word contracts through this, each with an amendment that
moves the deadline and one that doesn't. The supply agreement was also
run in real Claude Code (Sonnet), five times, two sessions each: record the deadline, amend the file,
then ask a new session. All five gave the new deadline, 1 April, and said the 17 April reminder was
wrong. An earlier round of three, before the fixes above, got two right. The larger held-out
evaluation was run on v1.2 and has not been repeated on v1.6.

## Tools

| Tool | What it does |
|---|---|
| `bb_add_entries` | Accepts `witness`, `derived_from`, `value` and `rule` on each entry |
| `bb_witness` | Attach or replace a witness on existing entries |
| `bb_verify` | Run witnesses: `scope` is `answer` (default), `all`, or a list of entry IDs |
| `bb_impact` | Read-only: if this entry were false, what breaks? |
| `bb_reaffirm` | Settle at-risk entries: `holds` restores them, `retract` retracts them and ripples on |
| `bb_synthesis` | Verifies the answer's witnesses first (`verify: false` to skip) |
| `bb_receipt` | Save an answer with what it rests on, to check later |
| `bb_check_receipt` | Check a receipt: holds, or what changed, from what to what, and why |
| `bb_export` | `format: "memo"` writes the memo view |

Blackboards without witnesses behave exactly as before.

## Out of scope for now

- Running shell commands as witnesses: an MCP server executing arbitrary
  commands is a security risk.
- LLM-judged witnesses ("does this page still say roughly X?"). Possible later
  behind an opt-in, but it breaks the zero-model-calls property.
