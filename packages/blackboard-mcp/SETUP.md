# Blackboard MCP setup

Requires Node.js 18 or later. The published package is [`@iqidis/blackboard-mcp`](https://www.npmjs.com/package/@iqidis/blackboard-mcp); source lives in [`dl1683/irys-stateful-swarms`](https://github.com/dl1683/irys-stateful-swarms).

## Published package

Register the stdio server directly:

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

For Claude Code:

```bash
claude mcp add blackboard -- npx @iqidis/blackboard-mcp
```

For Codex CLI, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.blackboard]
command = "npx"
args = ["-y", "@iqidis/blackboard-mcp"]
```

## From source

```bash
git clone https://github.com/dl1683/irys-stateful-swarms.git
cd irys-stateful-swarms/packages/blackboard-mcp
npm ci
npm run build
npm test
```

Register `dist/index.js` as the stdio entry point, or use the self-contained `claude-plugin/server/index.mjs` bundle. See the [plugin guide](claude-plugin/README.md).

The server stores boards below `.blackboard/` in `BLACKBOARD_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, or the current working directory, in that priority order.

## API

The server exposes exactly six tools: `bb_open`, `bb_record`, `bb_links`, `bb_check`, `bb_packet`, and `bb_export`. Tool responses are JSON text payloads with structured error objects.

See the [complete API reference](README.md#exact-six-tool-api).
