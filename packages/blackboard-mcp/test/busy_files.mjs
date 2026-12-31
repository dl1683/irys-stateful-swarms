// Preloaded into a server by test_trust.mjs. Makes file calls fail the way Windows does
// while another process has the file open, so those paths are tested on every system.
import { createRequire, syncBuiltinESMExports } from "module";

const fs = createRequire(import.meta.url)("fs");
const always = process.env.BB_TEST_BUSY === "rename-always";
Object.defineProperty(process, "platform", { value: "win32" });

for (const name of ["renameSync", "readFileSync", "writeFileSync", "rmSync"]) {
  const real = fs[name];
  fs[name] = (path, ...rest) => {
    const watched = /[\\/]\.blackboard[\\/]/.test(String(path)) && (name !== "writeFileSync" || rest[1]?.flag === "wx");
    if (watched && (always ? name === "renameSync" : Math.random() < 0.25)) {
      throw Object.assign(new Error(`EPERM: operation not permitted, ${name}`), { code: "EPERM" });
    }
    return real(path, ...rest);
  };
}
syncBuiltinESMExports();
