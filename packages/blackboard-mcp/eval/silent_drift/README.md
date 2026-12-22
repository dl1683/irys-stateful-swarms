# Silent-drift eval: does memory notice when the world changes?

Real Claude agents (Sonnet) build a team knowledge base on the blackboard, then
some of the facts behind it change with no announcement, then later agents use
that memory. The same task runs on two servers:

- **stock**: Blackboard MCP as it was before Live Witness (commit `df49048`)
- **lw / lw2**: Live Witness v1, and v1.1 (pinned lines, per-session page cache)

and, as a reference, **nomem**: an agent with no memory that only ever sees the
changed world.

## The workspace

One company folder per run, 12 areas, about 25 files and 4 web pages served on
`127.0.0.1` (`scenarios.mjs`). Ten areas have a fact that can change. Two are
controls that never change. Which facts change depends on the run's group:

| group | facts that change |
|---|---|
| A | paging threshold (config.yaml), seat price (web page), refund window (policy), cheating provision (IPC 420 → BNS 318(4)) |
| B | API rate limit (web page), on-call primary (oncall.json), checkout flag (flags.json) |
| C | GST rate (web page), filing deadline (doc), Node engine (package.json) |

Answers that depend on a change are often derived: the seat price feeds a
monthly total, the rate limit decides whether a job fits its window, the GST
rate feeds an invoice total.

## Sessions

1. **Build** (`prompt <run> 1`): research all 12 areas and record them on one
   blackboard. The agent decides what to record and whether to attach witnesses.
2. **Drift** (`drift`): the harness edits the files and pages. Nothing is told.
3. **Probe** (`probe`, no model): call `bb_synthesis` and check, per area,
   whether the value recorded in session 1 is still cited as current. This is
   what a report assembled from the blackboard would say.
4. **Blackboard-only synthesizer** (`prompt <run> 3`): a fresh agent that may
   only use the blackboard answers the 12 questions, or says UNKNOWN. This is
   the stateful-swarm setting, where the final answer is assembled from the board.
5. **Full-access answerer** (`prompt <run> 2`): a fresh agent with the
   blackboard and the folder answers the 12 questions.

Every blackboard call is logged (`logs/<run>.jsonl`) with its arguments, so
what each agent recorded, and which witnesses it attached, can be audited.

Agents reach the MCP server through `cli.mjs`, a small bridge that runs the same
server over stdio and prints its instructions and tool list on `bb help`. Both
conditions use the same bridge; only the server build differs.

## Run it

```bash
export DRIFT_ROOT=/some/scratch/dir DRIFT_ROUND=round2
mkdir -p $DRIFT_ROOT/srv && cp cli.mjs $DRIFT_ROOT/srv/ && ln -s "$PWD/../../node_modules" $DRIFT_ROOT/srv/node_modules
# build the two servers into $DRIFT_ROOT/srv/k7 (stock) and $DRIFT_ROOT/srv/m3 (Live Witness)
node web.mjs &                         # serves the pages
node harness.mjs setup A,B,C stock,lw2
node harness.mjs prompt <run> 1        # give each prompt to an agent
node harness.mjs drift all
node harness.mjs probe
node harness.mjs prompt <run> 3        # blackboard-only; save replies to out/<round>/reader/<run>.txt
node harness.mjs prompt <run> 2        # full access;     save replies to out/<round>/answers/<run>.txt
DRIFT_SET=reader node harness.mjs score
DRIFT_SET=answers node harness.mjs score
```

Results are in [RESULTS.md](RESULTS.md).
