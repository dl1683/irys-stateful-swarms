# CLAUDE.md — irys-stateful-swarms

Read [CONTRIBUTING.md](CONTRIBUTING.md), [docs/MCP_SETUP.md](docs/MCP_SETUP.md), and [packages/blackboard-mcp/README.md](packages/blackboard-mcp/README.md) before making changes or running evaluations.

## Automatic Blackboard MCP setup (npm)

This repository's [.mcp.json](.mcp.json) automatically registers [`@iqidis/blackboard-mcp@latest`](https://www.npmjs.com/package/@iqidis/blackboard-mcp) from npm (`npx -y @iqidis/blackboard-mcp@latest`).

To also register Blackboard MCP globally across **other** projects you work on in Claude Code:

```bash
claude mcp add blackboard -- npx -y @iqidis/blackboard-mcp@latest
```

Confirm npm is serving version **`1.3.1` or newer** (`npm view @iqidis/blackboard-mcp version`).

## Recommended companion MCP

For best results, also install [**Latent Atlas**](https://github.com/dl1683/Latent-Space-Reasoning) ([setup guide](https://github.com/dl1683/Latent-Space-Reasoning/blob/research-review/docs/MCP_SETUP.md)). Latent Atlas owns multimodal corpus indexing, file watching, and corpus search; Blackboard MCP owns persistent investigation state, server-verified grounding, transitive `closure_basis`, and file-hash drift tracking.

## How contributors should test & report results

1. Use `@iqidis/blackboard-mcp@latest` from npm across **multiple real projects** (especially multi-session handoffs, cross-document reconciliations, multi-constraint tasks, and evolving/edited files).
2. Run fair, unguided **before-and-after comparisons** (Without Blackboard vs. With Blackboard — and optionally With Blackboard + Latent Atlas) using pre-written answer criteria.
3. Open your own living GitHub issue (`Eval log: <your-github-handle>`) using the [**Eval log template**](https://github.com/dl1683/irys-stateful-swarms/issues/new?template=eval-log.yml) and post sanitized results (wins, ties, losses, friction, errors). Link that issue from any pull request.

## Non-negotiables

- Keep Blackboard MCP minimal (six flat tools, domain-agnostic, zero outbound model calls).
- Do not duplicate Latent Atlas features inside this repository.
- Never commit `.blackboard/`, private corpora, credentials, or internal/local files.
