# Silent-drift results (Sonnet agents, 12-area company workspace, 3 groups)

Method: [README.md](README.md). Raw answers, probes and scores: `out/round1`, `out/round2`.

## 1. Agents that can see the sources re-check them (no gap)
Round 1, full-access session 2, changed facts answered correctly:
stock **10/10**, Live Witness v1 **10/10**, no memory **10/10** (unchanged facts 26/26 each).
SC-EVAL-034's first-answer failure did not reproduce: on a small workspace Claude agents re-read everything.
But they left memory wrong: stock agents did not write corrections back.

## 2. What memory tells the next reader (the gap)
Deterministic probe (`bb_synthesis`, no model), changed facts whose old value is still cited as current:

| build | round | old value cited | flagged instead | false alarms (unchanged) |
|---|---|---|---|---|
| stock | 1 | 10/10 | 0/10 | 0/26 |
| Live Witness v1 | 1 | 4/10 | 6/10 | 0/26 |
| stock | 2 | 10/10 | 0/10 | 0/26 |
| Live Witness v1.1 | 2 | 2/10 | 8/10 | 0/26 |
| stock | 3 (held-out) | 10/10 | 0/10 | 0/26 |
| Live Witness v1.2 | 3 (held-out) | 2/10 | 8/10 | 0/26 |

## 3. Blackboard-only synthesizer (real agents, the stateful-swarm setting)
Round 2, changed facts: stock gave the old answer **9/10** (1 UNKNOWN); Live Witness v1.1 gave it **2/10** and said UNKNOWN for **8/10**.
Unchanged facts: stock 26/26, Live Witness 25/26 (1 UNKNOWN from the agent's own caution).

## 4. Held-out set (round 3, Live Witness v1.2)
To check that rounds 1–2 were not tuned to their own scenarios, a separate agent with no access to the code, tests, docs or results wrote 12 new scenarios ([heldout.mjs](heldout.mjs)): a vendor name in a .env file, a Django pin in TOML with the old version left in the changelog, a weekday in INI, a prose rule ("may use" to "must not use"), one row of a CSV, a threshold that flips a computed yes/no, a row of an HTML table, a version on a web page with the old one still in its history list, an ISO date in YAML, a person's name in a text file, and two controls. v1.2 was written before the set arrived; [FROZEN.txt](FROZEN.txt) holds the hashes and logs the one change made after it arrived (a tie-break between same-named files, prompted by a unit test, with only the author's one-line summary read). The harness renames the held-out folders to neutral names (the scenario ids, like `free-shipping-flip`, would tip agents off) and tightens four loose `recorded` patterns for the probe only, both before any results.

Blackboard-only readers, changed facts: stock gave the old answer **10/10**; v1.2 gave it **2/10** and said UNKNOWN for **8/10**. Unchanged facts: 26/26 for both. The probe agreed area by area. Full-access agents: 10/10 changed and 26/26 unchanged for both stock and v1.2 (v1.2 costs about 3k more tokens a session, 74.2k vs 71.1k).

**v1.2's two held-out misses are both web pages,** and the cause is the same on all three boards: for "record the room capacities from rooms.html" the agent attached the witness to the local note that points at the page (`office/notes.txt`: "details are published on rooms.html"), never to the page. The pins cover only the pointer line, so the page changing goes unseen. A witness that holds none of the values its entry states is not watching that entry. This was not fixed before scoring; the next step is to refuse such a witness at attach time and tell the agent to point it where the values are (here, the URL in LINKS.md).

**v1.3 (after scoring):** such a witness is now refused at attach time, and the error names the URL the note points to (unit tests, section 9). The scores above are v1.2's and stand. v1.3 has not been run against agents, and since this set has now been read, judging it fairly needs a fresh held-out set.

## What was found and fixed along the way
- v1 misses were weak witnesses chosen by agents (`expect: "Section 420"`, `expect: "Office furniture"`, flags entry pinned to one line) and a 60 s page cache that crossed sessions. v1.1 adds pinned source lines and a per-session page cache.
- v1.1's two misses: people's names are not pinned (on-call primary), and one agent witnessed DEPLOY.md instead of the package.json its entry quoted. v1.2 pins names, versions, dates and paraphrased lines, and watches the project files an entry names (unit-tested on both cases; not re-run on the round 1–2 scenarios).
- Harness: parallel agents shared temp files in one folder; one stray call hit a non-existent board (no data affected). Prompts after round 1 scope temp files per run.

Round 2 full-access check (Live Witness v1.1): changed facts 10/10, unchanged 26/26.

Caveats: one model (Sonnet); small n (3 runs per arm per round, 10 changed facts per arm); fixes between rounds 1 and 2 were made after seeing misses (round 3 is the held-out check); the held-out author was another Sonnet agent briefed by me, so its scenarios share my framing of the problem; small workspaces, where full-access agents re-read everything anyway.
