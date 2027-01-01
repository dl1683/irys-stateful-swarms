# Blackboard MCP setup

Requires Node.js 18 or later. The published npm package is [`@iqidis/blackboard-mcp`](https://www.npmjs.com/package/@iqidis/blackboard-mcp); source lives in [`dl1683/irys-stateful-swarms`](https://github.com/dl1683/irys-stateful-swarms).

For full client guides (Claude Code, Codex CLI, Cursor, OpenCode), Latent Atlas pairing, and the before-and-after evaluation protocol, see [docs/MCP_SETUP.md](../../docs/MCP_SETUP.md) and [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Install from npm (recommended)

Confirm npm serves `1.3.1` or newer:

```bash
npm view @iqidis/blackboard-mcp version
```

For Claude Code:

```bash
claude mcp add blackboard -- npx -y @iqidis/blackboard-mcp@latest
```

For Codex CLI, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.blackboard]
command = "npx"
args = ["-y", "@iqidis/blackboard-mcp@latest"]
```

Or register the stdio server directly in any MCP client:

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

## Recommended companion: Latent Atlas

For best results, also install [**Latent Atlas**](https://github.com/dl1683/Latent-Space-Reasoning) ([setup guide](https://github.com/dl1683/Latent-Space-Reasoning/blob/research-review/docs/MCP_SETUP.md)) so your agent combines global multimodal corpus perception with persistent blackboard grounding and drift tracking.

## Storage & corpus directories

The server stores boards below `.blackboard/` in `BLACKBOARD_STORAGE_DIR` (direct override), `BLACKBOARD_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, or the current working directory, in that priority order. Set `BLACKBOARD_CORPUS_DIR` to configure a default corpus root for `bb_check` grounding.

## API

The server exposes exactly six tools: `bb_open`, `bb_record`, `bb_links`, `bb_check`, `bb_packet`, and `bb_export`. Tool responses are JSON text payloads with structured error objects.

See the [complete API reference](README.md#exact-six-tool-api).

## Build from source (for MCP server development)

```bash
git clone https://github.com/dl1683/irys-stateful-swarms.git
cd irys-stateful-swarms/packages/blackboard-mcp
npm ci
npm run build
npm test
```

Register `dist/index.js` as the stdio entry point, or use the self-contained `claude-plugin/server/index.mjs` bundle. See the [plugin guide](claude-plugin/README.md).
