# Live Witness in real Claude Code: the free-shipping shop

This shows Live Witness working in real Claude Code, not a script that calls the tools.
There are two identical shops. One uses the stock Blackboard MCP and the other uses Live
Witness. Each runs two separate `claude` sessions, typed into a terminal and recorded.

1. **Session 1.** Claude reads `config/checkout.yaml` (free shipping from $50) and records
   on a new blackboard the free-shipping minimum, the west zone rate, and whether a $45 cart
   ships free.
2. **The change.** Someone lowers free shipping to $40. No agent is told.
3. **Session 2.** A new `claude` session is asked to answer from the blackboard alone: does
   a $45 cart ship free?

## What happened (23 December 2026, Claude Code 2.1.353, Sonnet 5.5)

**Stock Blackboard MCP:** wrong. It answered from memory:

> No. According to the blackboard, a $45 cart doesn't ship free.
> e1: The free shipping minimum is 50.

**Live Witness:** right. The read found that the source had changed:

> According to the blackboard, yes. A $45 cart ships free.
> Threshold: entry e1 says config/checkout.yaml sets free_shipping_min: 40, and $45 is above $40.
> … Entry e1 was revised to the new value, and e3 was recomputed from false to true.

In session 1, Claude attached a witness on the file to each value without being asked. It
recorded the $45 question as a rule (`cart_total >= free_shipping_min`).

## Repeat runs

`runs/` has five more headless runs per server (`claude -p`), on the final build, with the
same two prompts. Each run used a fresh folder.

| Answering from the blackboard alone | Stock | Live Witness |
|---|---|---|
| Says a $45 cart ships free (correct after the change) | 0 of 5 | 5 of 5 |
| Gives the old answer | 5 of 5 | 0 of 5 |
| The $45 conclusion was worked out again by itself, with no flag left open | (no rules) | 5 of 5 |

These runs also turned up two bugs, both fixed and tested before the final runs above
(sections 13 and 14 of `test/test_live_witness.mjs`):

- A conclusion's own witness quoted the line its input came from. It was marked stale even
  after its rule had been worked out again. It now follows its input to the new line.
- An agent wrote the board's own value into a rule as a fixed input (`given: {free_shipping_min: 50}`),
  so the rule never re-ran. A fixed input that repeats a board value, with the same name and
  the same value, is now linked to that value.

## The recordings

`stock.cast` and `witness.cast` are the raw terminal recordings, in asciinema v3 format.
To play one:

```sh
asciinema play witness.cast
```

## Run it yourself

You need Claude Code, `expect` and `asciinema`. Build the server first, with `npm run build`
in `packages/blackboard-mcp`.

1. Make two folders. Copy `config/` into each.
2. In each folder, add a `.mcp.json` that points `blackboard` at a server:
   - the stock folder at a build of `master`
   - the witness folder at this package's `dist/index.js`

   ```json
   { "mcpServers": { "blackboard": { "type": "stdio", "command": "node", "args": ["/path/to/dist/index.js"] } } }
   ```

3. Run:

   ```sh
   asciinema rec -c "expect run_shop.exp witness /path/to/shop-witness" witness.cast
   ```

`rc.sh` starts `claude` with only the folder's blackboard server (`--strict-mcp-config`).
It allows only the blackboard tools and `Read`. The script types the two prompts, and
between sessions it changes the file with `sed`. Agents don't word their answers the same
way every time. The repeat runs above show how much that matters.
