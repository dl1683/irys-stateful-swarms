import { spawnSync } from "child_process";
import { join } from "path";
import { build } from "esbuild";

const root = process.cwd();
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const compiled = spawnSync(process.execPath, [tsc, "-p", join(root, "tsconfig.json")], {
  cwd: root,
  stdio: "inherit",
});
if (compiled.status !== 0) process.exit(compiled.status || 1);

await build({
  entryPoints: [join(root, "src", "index.ts")],
  outfile: join(root, "claude-plugin", "server", "index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  sourcemap: false,
  logLevel: "warning",
});
