# Contributing to irys-stateful-swarms & Blackboard MCP

Three things are expected of every contributor: know the project's scope and design principles, test the published Blackboard MCP on real work across multiple projects, and keep pull requests focused.

## 1. Load the project state first

Before you open a pull request or propose a feature, read these in order:

1. [README.md](README.md): mission, scope boundary, and public benchmark snapshots.
2. [docs/MCP_SETUP.md](docs/MCP_SETUP.md): how to install `@iqidis/blackboard-mcp` from npm, optionally pair it with Latent Atlas, and run fair before-and-after comparisons.
3. [packages/blackboard-mcp/README.md](packages/blackboard-mcp/README.md): the exact six-tool API and measurement contract.
4. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the state model, defeasible closure, and execution flow.

### Hard design constraints

- **More measurement, less guidance:** prefer deterministic state measurements over prompt rules or domain heuristics.
- **Keep the MCP surface minimal and domain-agnostic:** `@iqidis/blackboard-mcp` intentionally exposes **six flat tools** (`bb_open`, `bb_record`, `bb_links`, `bb_check`, `bb_packet`, `bb_export`) and makes **zero outbound model calls**. Do not add domain-specific tools, LLM hooks inside the MCP server, or task-specific scaffolding.
- **Respect the scope boundary with [Latent-Space Reasoning](https://github.com/dl1683/Latent-Space-Reasoning):** multimodal corpus indexing, file watching, OCR/audio/video parsing, and corpus search belong in **Latent Atlas**, not here. This repository owns investigation coordination, provenance/grounding checks, defeasible closure, convergence gating, evaluation rails, and deliverable synthesis.

## 2. Run real end-to-end MCP tests (mandatory dogfooding)

Unit tests alone are not enough — and if you already work with an AI coding tool (Claude Code, Codex CLI, Cursor, OpenCode, or any MCP-compatible client), the highest-value contribution right now is **real before-and-after evaluation across multiple projects**.

1. **Install from npm** (always use the published npm package so you are testing the exact release users run):
   - Follow [docs/MCP_SETUP.md](docs/MCP_SETUP.md) to register `@iqidis/blackboard-mcp@latest` (`v1.3.1+`).
   - **For best results, also install [Latent Atlas](https://github.com/dl1683/Latent-Space-Reasoning/blob/research-review/docs/MCP_SETUP.md)** so your agent has both global corpus perception (Latent Atlas) and persistent investigation state, grounding, and drift tracking (Blackboard MCP).
2. **Test across multiple real projects and multi-session workflows:**
   - Single-turn quick Q&A rarely needs a persistent board. Test tasks where state actually matters: multi-session handoffs, long cross-document reviews, multi-constraint deliverables, open-ended audits, or folders whose files change between sessions.
   - Aim to test across **at least 2–3 different projects or domains** (codebases, docs/specs, PDFs/spreadsheets, policy/legal/financial folders, research repos).
3. **Run fair before-and-after comparisons:**
   - Write down what a correct, grounded answer must cover **before** running any session.
   - Run the same task with the same agent, model, and bare prompt **without Blackboard** and **with Blackboard connected** (and optionally a third arm **with Blackboard + Latent Atlas**), without coaching the agent to call MCP tools.
   - Report **both** ways to win on **intelligence per dollar**:
     - **Stronger grounded answers at comparable spend:** fewer unsupported claims, caught contradictions or stale evidence after edits, better multi-session continuity, higher constraint coverage.
     - **Matched grounded quality at lower cost or wall time:** fewer redundant rereads or rework across sessions.
   - **Ties and losses are just as valuable as wins.** Report every run honestly, not only the best ones.
4. **Open your own living `Eval log` issue:**
   - Create one issue using the [**Eval log** template](https://github.com/dl1683/irys-stateful-swarms/issues/new?template=eval-log.yml) titled `Eval log: <your-github-handle>`.
   - Post dated update comments as you test across more projects.
   - Include practical feedback too: setup friction, tool confusion, `bb_check` / `bb_links` false positives or misses, token overhead, exact errors, OS, Node version, and client version.
   - **Issues are public:** strip private filenames, paths, questions, credentials, and document excerpts before posting.
   - Link your `Eval log` issue from any related pull request.

## 3. Branch and pull request hygiene

- **One focused idea per pull request.** Explain what changes, why it improves the system generally (not just for one benchmark or domain), and what evidence would falsify it.
- **Update relevant docs and tests in the same pull request** when behavior changes.
- **List the exact verification commands you ran and their results:**
  - For Blackboard MCP changes (`packages/blackboard-mcp`):
    ```bash
    cd packages/blackboard-mcp
    npm ci
    npm run build
    npm test
    ```
  - For Python loop / evaluation harness changes:
    ```bash
    python -m pytest tests -q
    ```
- **Never commit** `.blackboard/` state, local scratch data, credentials, private corpora, or generated caches. Stage files explicitly by path and inspect `git diff` before pushing.
