# Blackboard MCP Claude Code plugin

Version 1.3.1. The plugin registers the six-tool Blackboard MCP server from the self-contained `server/index.mjs` bundle. It requires Node.js 18 or later and needs no local dependency installation.

The plugin exposes `bb_open`, `bb_record`, `bb_links`, `bb_check`, `bb_packet`, and `bb_export`. See the [package API reference](../README.md#exact-six-tool-api) and [setup guide](../SETUP.md).

## Rebuild

From the [`packages/blackboard-mcp/`](https://github.com/dl1683/irys-stateful-swarms/tree/master/packages/blackboard-mcp) directory in `dl1683/irys-stateful-swarms`:

```bash
npm ci
npm run build
npm test
```

The same build compiles `dist/index.js` and rebuilds this plugin bundle. The test suite exercises both artifacts.

The published npm package is [`@iqidis/blackboard-mcp`](https://www.npmjs.com/package/@iqidis/blackboard-mcp).
