#!/usr/bin/env node
// Serves DRIFT_ROOT/web/<run>/<page> on 127.0.0.1:DRIFT_PORT, uncached, re-read on every request.
import { createServer } from "http";
import { readFileSync, existsSync } from "fs";
import { join, normalize } from "path";

const root = join(process.env.DRIFT_ROOT, "web");
const port = Number(process.env.DRIFT_PORT || 8765);
createServer((req, res) => {
  const p = normalize(join(root, decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (!p.startsWith(root) || !existsSync(p)) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(readFileSync(p));
}).listen(port, "127.0.0.1", () => console.log(`serving ${root} on ${port}`));
