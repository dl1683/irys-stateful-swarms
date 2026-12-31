# Blackboard MCP Claude Code plugin

Version 1.0.0. The plugin registers the six-tool Blackboard MCP server from the self-contained `server/index.mjs` bundle. It requires Node.js 18 or later and needs no local dependency installation.

## Rebuild

From `packages/blackboard-mcp/`:

```sh
npm ci
npm run build
npm test
```

The same build compiles `dist/index.js` and rebuilds this plugin bundle. The test suite exercises both artifacts.
