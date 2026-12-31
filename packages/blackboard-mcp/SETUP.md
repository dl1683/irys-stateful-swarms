# Blackboard MCP setup

Requires Node.js 18 or later.

```sh
cd packages/blackboard-mcp
npm ci
npm run build
npm test
```

Register `dist/index.js` as a stdio MCP server, or use the bundled `claude-plugin/server/index.mjs`. The server stores boards below `.blackboard/` in `BLACKBOARD_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, or the current working directory, in that priority order.

The server exposes exactly six tools: `bb_open`, `bb_record`, `bb_links`, `bb_check`, `bb_packet`, and `bb_export`. Tool responses are JSON text payloads with structured error objects.
