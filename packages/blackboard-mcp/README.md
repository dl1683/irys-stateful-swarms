# Blackboard MCP

Persistent structured reasoning for AI agents. Zero API calls, zero cost.

Blackboard MCP gives any AI agent (Claude Code, Codex, or anything that speaks MCP) a shared, typed, provenance-tracked knowledge base that persists across sessions. Instead of treating every interaction as a fresh start, agents build cumulative analytical state: observations grounded in source documents, analyses with confidence scores, calculations with supporting evidence, and gaps that flag what's still missing. The blackboard survives between sessions, so the next agent picks up where the last one left off.

## Live Witness: memory that notices when it goes out of date

Memory that persists has a catch. When a config file, a contract or a web page changes after a session, the blackboard still holds the old fact. The next agent reads it, trusts it and answers wrong, with full confidence. Stateful Codex measured exactly this: after an outside change, the memory-equipped agent got 0 of 10 first answers right, against 7.5 of 10 for an agent with no memory (SC-EVAL-034).

Live Witness gives each fact a way to check itself, and each conclusion a way to work itself out again, with no model calls:

- **A witness on every fact.** A witness names where the fact came from (a registered document, a project file or a URL) and pins the lines that carry its values: numbers, names, versions, dates, the sentence it paraphrases. If any of those lines changes, the witness breaks. A witness has to hold the values it guards, so pointing one at a note that only says "see rooms.html" is refused, and the error names the page to witness instead.
- **Reads check themselves.** `bb_get_state` and `bb_search` re-check the witnesses of the entries they return before returning them, so an agent never reads a stale fact as current.
- **Values that follow their source.** A fact can name the one value it states: `value: {name: "qualifying_years", is: 5}`. The value is found in its source line, written in digits or in words ("five years", "forty-eight hours"). If a later version of the source changes only that value, the fact is rewritten with the new value, not just marked stale.
- **Conclusions that work themselves out again.** A conclusion can carry its working as a rule, `contract_years >= qualifying_years`, with what it says for each outcome. When an input changes, the rule runs again and the conclusion is rewritten from those outcomes. If the answer comes out the same, nothing built on it is disturbed. If it differs, any advice written in plain words that rests on it is flagged for review, because only rules are rewritten automatically.
- **Deadlines that move with the contract.** Dates are values too, and rules can count with them: `term_end - notice_days`. Word files can be witnessed directly. If an amended contract changes the notice period from 60 to 90 days, "the last day to give notice is 1 May 2027" becomes 1 April 2027, and the reminder resting on it is flagged. [Four worked contracts](examples/contract_deadlines).
- **Lineage the agent doesn't have to write.** Which facts a conclusion rests on is inferred from the entry IDs it mentions and the values it shares. When a witness breaks, the fact becomes `stale`, everything resting on it becomes `at_risk`, and a re-verification signal opens. If the source changes back, the fact heals.
- **Answer receipts.** `bb_receipt` saves an answer with every fact and source line it rests on. Later, `bb_check_receipt` says whether the answer still holds, or which statements changed, from what to what, and why. The same check runs from a shell or CI: `blackboard-receipt <receipt.json>` exits 0 if the answer holds and 1 if it changed, even without the blackboard.
- **A memo view.** `bb_export` with `format: "memo"` prints the board as a numbered memo with a source note beside each paragraph. If a source changed after it was written, the memo shows as a redline.

Here, the gratuity rule for fixed-term staff changes from five years of service to one, as it did under India's Labour Codes in November 2025:

![The memo after the rule changed: three paragraphs re-worked, one re-checked with the same answer, two flagged for review](docs/memo-redline.jpg)

Paragraph 1 is rewritten from the source. The eligibility conclusion flips, and the money follows it: Rs 0 becomes Rs 20,769 per worker and Rs 24,92,280 in total. The supervisors' conclusion is re-checked and still holds, so the advice under it stays untouched. Two pieces of advice that said "no provision needed" are flagged for review, and the answer receipt issued that morning now says the answer no longer holds. The working-hours analysis is never re-run, because nothing it uses changed.

When a fact breaks outright (the line is gone, not just the value), `bb_export` can replay how the break spread through the graph:

![Blast radius: one config change, four conclusions now at risk](docs/blast-radius.jpg)

**Does it work with real agents?** We tested it on Sonnet agents across three rounds. In round 3, a separate agent wrote 12 scenarios blind, after the code was frozen. Each run:

1. One agent builds memory from a small project of files and web pages.
2. Ten facts change underneath that memory.
3. A new agent answers from the blackboard alone.

| Held-out round, 10 changed facts and 26 unchanged | Stock Blackboard MCP | Live Witness |
|---|---|---|
| Reader gives the old, now wrong, answer | 10 / 10 | 2 / 10 (8 say it's unknown and must be re-checked) |
| Wrong alarms on facts that didn't change | 0 / 26 | 0 / 26 |
| Agent that can also read the files: changed facts right | 10 / 10 | 10 / 10 |
| Tokens per session | 71.1k | 74.2k |

The table measures witnesses, stale facts and at-risk conclusions. Values that follow their source, rules and receipts came later. `npm test` covers them, and they have now been run in real Claude Code as well. [examples/claude_code_shop](https://github.com/yugesh1111/irys-live-witness/tree/live-witness/packages/blackboard-mcp/examples/claude_code_shop) has the recorded sessions and five repeat runs per server. Stock memory gave the old answer 5 of 5 times. Live Witness answered correctly 5 of 5 times, and in each run the conclusion was worked out again by itself.

Both misses were facts from web pages. Each time, the agent witnessed a local note that pointed to the page, not the page itself. The refusal described above fixes that. It came after scoring, so the table doesn't include it. Caveats: one model, small numbers, and the scenario author was also a model, working from our brief. When an agent can re-read the files itself, it gets the same score either way. The difference shows when answers come from memory, which is the reason to have memory in the first place.

- Videos: [3-minute demo](https://youtu.be/6o8AY8h6Hyo), and a [6-minute walkthrough](https://youtu.be/z7rsY5fJR5Q) of how it works and how it was tested.
- Design: [LIVE_WITNESS.md](LIVE_WITNESS.md)
- Method, all three rounds and raw answers: [eval/silent_drift](https://github.com/yugesh1111/irys-live-witness/tree/live-witness/packages/blackboard-mcp/eval/silent_drift)
- Tests: `npm test` runs 194 checks: the original 50, plus 144 for Live Witness.
- Legal memo demo: `npm run build`, then `node examples/legal_memo_demo.mjs build /tmp/memo` writes `/tmp/memo/memo.html` and an answer receipt. `node examples/legal_memo_demo.mjs amend /tmp/memo` changes the rule; open the memo again and switch between "As written" and "Now".
- Real Claude Code run: [examples/claude_code_shop](https://github.com/yugesh1111/irys-live-witness/tree/live-witness/packages/blackboard-mcp/examples/claude_code_shop) has the two-session shop demo, as raw terminal recordings plus five repeat runs per server.
- Blast-radius demo: `node examples/blast_radius_demo.mjs "$PWD/dist/index.js" /tmp/blast.html`, then open `/tmp/blast.html`.

Blackboards without witnesses behave exactly as before.

## Quick start

### With Claude Code

One-liner, from your project root:

```bash
claude mcp add blackboard -- npx @iqidis/blackboard-mcp
```

Or add directly to your project's `.mcp.json`:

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

### With Codex CLI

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

### From source

```bash
git clone https://github.com/dl1683/irys-stateful-swarms
cd irys-stateful-swarms/packages/blackboard-mcp
npm install && npm run build
node dist/index.js
```

## Contents

- [Live Witness](#live-witness-memory-that-notices-when-it-goes-out-of-date)
- [Quick start](#quick-start)
- [SWE-bench Verified results](#swe-bench-verified-results)
- [Multi-model scaling experiment](#multi-model-scaling-experiment)
- [How it works](#how-it-works)
- [Tools](#tools)
- [Entry types](#entry-types)
- [Relationships](#relationships)
- [Interactive HTML export](#interactive-html-export)
- [Screenshots](#screenshots)
- [Typical workflow](#typical-workflow)
- [Continuing from a previous session](#continuing-from-a-previous-session)
- [Storage](#storage)

## SWE-bench Verified results

On [SWE-bench Verified](https://www.swebench.com/) (500 real GitHub issues), Sonnet 4.6 + Blackboard MCP resolved **73% of evaluated instances** using only a minimal API wrapper: no file navigation, no shell tools, no retry logic. Claude Code's fully-engineered agent scaffold achieves 79.6% with the same model. Codex CLI achieves 69.2% with o4-mini.

A bare-bones scaffold with Blackboard MCP achieved 92% of Claude Code's performance and beat Codex CLI outright. The reasoning quality comes from the blackboard. If you're using Blackboard MCP inside Claude Code or Codex, you're running a better scaffold than what produced these numbers.

Full results: [`benchmarks/swebench/`](../../benchmarks/swebench/)

## Multi-model scaling experiment

We ran a controlled experiment to test whether blackboard state improves output quality, not just cost, across different models. Five configurations (Opus 4.6, Sonnet 4.6, Haiku 4.5, Fable 5 with blackboard, and Fable 5 without) each answered five sequential queries against Datadog's full public SEC filing corpus (1,857 files, 520 MB). Each blackboard-equipped model accumulated state across queries; the control started fresh every time.

The final query, a full investment thesis synthesis requiring integration of product, competitive, financial, and risk analysis, revealed the result:

| Config | Q5 file reads | Q5 tokens | Quality |
|---|---|---|---|
| **Fable 5 + BB** | **0 files** | **86K** | **Best**: cross-referenced BB entries to derive early-warning thesis from filing language shifts |
| Fable 5 (no BB) | 70 pages | 146K | Strong: page-level citations, thorough but no cross-domain connections |
| Opus 4.6 + BB | 0 files | 66K | Strong: structured analysis, identified competitive moat durability |
| Sonnet 4.6 + BB | 5 files | 123K | Competent but generic: template-like despite 32 BB entries |
| Haiku 4.5 + BB | 35 pages | 98K | Material factual errors: wrong revenue multiple, missed $1B debt |

**The blackboard made Fable produce better output than Opus, while reading zero files.** Fable+BB's synthesis included an insight about tracking disclosure language changes across risk factor filings as early warning signals, a connection that emerged from having risk factor data cross-linked with financial trajectory in the blackboard. This kind of structured cross-referencing doesn't happen when reading raw PDFs in isolation.

### What this means

The blackboard is a **quality amplifier**, not just a cost optimization. Structured accumulation forces the model to cross-reference findings across queries, producing analytical connections that wouldn't emerge from a single-pass read. The strongest models (Fable, Opus) use this most effectively. Haiku demonstrates the floor: the blackboard can't compensate for a model that makes factual errors during extraction.

### Amortization

Queries 1–4 showed no cost savings because each hit orthogonal sections of the corpus (products, competition, financials, risks). Amortization activated on the synthesis query when accumulated state overlapped with the query's needs. Every additional synthesis query after warming costs near-zero in file reads for blackboard-equipped configs.

| Config | Total tokens (5 queries) | Estimated cost |
|---|---|---|
| Opus 4.6 + BB | 569K | $4.55 |
| Sonnet 4.6 + BB | 684K | $3.29 |
| Haiku 4.5 + BB | 664K | $1.06 |
| Fable 5 + BB | 623K | $9.97 |
| Fable 5 (no BB) | 717K | $11.48 |

Fable+BB used 13% fewer total tokens than the control, and 41% fewer on the synthesis query specifically.

Full experiment outputs: [`examples/datadog-strategic-analysis/comparison/experiment/`](../../examples/datadog-strategic-analysis/comparison/experiment/)

## How it works

An agent working on a complex task creates a blackboard, reads documents, and records typed findings. Each finding carries source provenance (which document, which section, what evidence), confidence scores, and explicit relationships to other findings (supports, contradicts, supersedes). Signals flag open questions the agent needs to answer. The blackboard tracks convergence: how close the analysis is to being complete.

When the analysis is done, `bb_export` creates a self-contained interactive HTML visualization you can open in any browser. No server needed.

When a new agent session starts in the same project directory, it calls `bb_list`, finds existing blackboards, and builds on them instead of starting from scratch.

## Tools

Blackboard MCP exposes 20 tools:

### Core workflow

| Tool | What it does |
|------|-------------|
| `bb_create` | Create a new blackboard with a task description |
| `bb_add_document` | Register a document as a source: give its text, or a `path` in the project, Word files included |
| `bb_add_entries` | Record findings: observations, analyses, calculations, strategies, gaps |
| `bb_add_signal` | Flag an open question or gap that needs investigation |
| `bb_iterate` | Advance the blackboard to the next iteration |

### Inspection

| Tool | What it does |
|------|-------------|
| `bb_list` | List all blackboards in this project. **Call this first.** |
| `bb_get_state` | Get full blackboard state: entries, signals, documents, health |
| `bb_search` | Search entries by content, type, source, or confidence |
| `bb_mark_read` | Mark a document section as read (tracks reading progress) |

### Synthesis

| Tool | What it does |
|------|-------------|
| `bb_convergence` | Check if the analysis is ready: flags blockers, disputed entries, unread sources |
| `bb_synthesis` | Assemble the final answer from blackboard state: includes must-include entries, disputes, gaps |

### Persistence and visualization

| Tool | What it does |
|------|-------------|
| `bb_snapshot` | Save a named milestone snapshot (e.g., "after initial reading", "pre-synthesis") |
| `bb_diagram` | Generate a Mermaid graph of the reasoning topology |
| `bb_export` | Export an interactive HTML visualization: self-contained, opens in any browser |

### Live Witness

| Tool | What it does |
|------|-------------|
| `bb_witness` | Attach or replace a witness on existing entries (`bb_add_entries` also takes `witness` and `derived_from`) |
| `bb_verify` | Run witnesses: on what the answer cites (default), on everything, or on a list of entries |
| `bb_impact` | Read-only: if this entry were false, what would break? |
| `bb_reaffirm` | Settle at-risk entries: `holds` restores them, `retract` retracts them and the change ripples on |
| `bb_receipt` | Save an answer with every fact and source line it rests on, to check later |
| `bb_check_receipt` | Check a receipt now: does the answer still hold, and if not, what changed and why |

`bb_add_entries` also takes `value` (the named value a fact states) and `rule` (how a conclusion is worked out from named values, and what it says for each outcome). The package also installs `blackboard-receipt`, which checks a receipt from a shell or CI.

## Entry types

Every finding recorded on the blackboard has a type:

| Type | Purpose | Example |
|------|---------|---------|
| `observation` | Source-grounded fact | "Section 2.06 specifies an annual agency fee of $50,000" |
| `analysis` | Interpretation or conclusion | "The agency fee deviates from the commitment letter by $100,000" |
| `calculation` | Derived numeric or logical work | "Total exposure across all facilities: $1.2B" |
| `strategy` | Framing decision or approach | "Compare term sheet against draft clause-by-clause" |
| `gap` | Missing evidence or unresolved work | "SOFR floor not yet extracted from the credit agreement" |

## Relationships

Entries connect to each other explicitly:

- **supports_entries**: this finding backs up another finding
- **contradicts_entries**: this finding conflicts with another
- **supersedes_entries**: this finding replaces an outdated one
- **addresses_signals**: this finding answers an open question
- **opens_questions**: this finding raises a new question

These relationships form a directed graph. The HTML export visualizes this graph interactively, so you can see how evidence flows, where contradictions exist, and which conclusions are well-supported vs. fragile.

## Interactive HTML export

`bb_export` produces a self-contained HTML file. With `format: "memo"` it is a numbered memo with source notes in the margin, shown as a redline if a source changed after it was written. The default is the graph view, with:

- **Force-directed graph**: nodes are findings, edges are relationships, colors indicate type
- **Briefing tab**: narrative summary with key conclusions, evidence chains, and contradictions
- **Detail panel**: click any node to see full content, source evidence, confidence, and connected findings
- **Insights tab**: cross-document analysis, reasoning chains, source dependency mapping
- **Sources tab**: document coverage, topic clustering, reading progress
- **Iteration playback**: step through how the analysis evolved over time
- **Filters**: by type, status, confidence threshold, iteration, or search query
- **Blast radius**: replays how a broken witness spread to the conclusions resting on it (`B`)
- **Keyboard shortcuts**: `1-4` switch tabs, `Tab`/`Shift+Tab` cycle findings, `F` fit view, `B` blast radius, `Esc` deselect

No server required. Just open the HTML file in a browser.

## Screenshots

The screenshots below show the earlier dark theme.

**Graph overview with briefing panel**: force-directed graph of 146 findings from a Datadog financial analysis. The briefing tab shows the bottom line, trust audit, and key conclusions with source attribution.

![Graph overview with briefing panel](screenshots/graph-overview.png)

**Node detail panel**: clicking any node reveals full content, confidence score, source provenance, tags, and all connected findings with their relationship types (supports, contradicts).

![Node detail panel](screenshots/node-detail.png)

**Source fragility analysis**: the skeptic lens shows what breaks if you remove each source document. Source coverage bars track reading progress across all documents in the corpus.

![Source fragility analysis](screenshots/source-analysis.png)

## Typical workflow

```
1. Agent calls bb_list → finds no existing blackboards
2. Agent calls bb_create with task description
3. Agent reads documents, calls bb_add_document for each
4. Agent records findings with bb_add_entries
   - Each entry includes type, content, source, confidence
   - Entries link to each other via supports/contradicts/addresses
5. Agent calls bb_add_signal for open questions
6. Agent calls bb_iterate to advance to next iteration
7. Repeat steps 4-6 as understanding deepens
8. Agent calls bb_convergence → checks if analysis is complete
9. Agent calls bb_synthesis → assembles final answer
10. Agent calls bb_export → creates interactive HTML
```

## Continuing from a previous session

```
1. Agent calls bb_list → finds existing blackboard
2. Agent calls bb_get_state → sees what was already recorded
3. Agent adds new entries, resolves open signals, addresses gaps
4. Agent calls bb_convergence → checks updated completeness
5. Agent calls bb_synthesis when ready
```

The blackboard state lives in `.blackboard/` in your project directory. It persists across sessions, across agents, and across tools. Any MCP-compatible agent can read and extend any blackboard in the project.

## Storage

All state is stored as JSON files in `.blackboard/<id>/`:

```
.blackboard/
├── <blackboard-id>/
│   ├── state.json          # Full blackboard state
│   ├── snapshots/          # Named milestone snapshots
│   └── exports/            # HTML visualizations
└── exports/                # Named exports (bb_export with path)
```

No database, no external services, no API calls, just files on disk.

## License

MIT
