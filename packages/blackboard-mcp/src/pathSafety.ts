import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "path";

export interface ContainedPathOptions {
  /** Allowed lowercased file extensions including the leading dot (e.g. [".html"]). */
  allowedExts?: string[];
}

function isWithin(baseAbs: string, targetAbs: string, allowEqual: boolean): boolean {
  const rel = relative(baseAbs, targetAbs);
  if (rel === "") return allowEqual;
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return false;
  return true;
}

/**
 * Resolve `userPath` strictly inside `baseDir`, blocking traversal (`../`),
 * absolute escapes, sibling-prefix bypasses (`exports-evil/`), symlinks pointing
 * outside `baseDir`, and disallowed extensions.
 */
export function resolveContainedPath(
  baseDir: string,
  userPath: string,
  opts: ContainedPathOptions = {},
): string {
  if (typeof userPath !== "string" || userPath.trim() === "") {
    throw new Error("Output path must be a non-empty string.");
  }
  if (userPath.includes("\0")) {
    throw new Error("Output path must not contain null bytes.");
  }
  if (userPath.endsWith("/") || userPath.endsWith("\\")) {
    throw new Error(`Output path must refer to a file, not a directory: ${userPath}`);
  }

  mkdirSync(baseDir, { recursive: true });
  const baseAbs = realpathSync(baseDir);

  const candidate = resolve(baseAbs, userPath);
  if (!isWithin(baseAbs, candidate, false)) {
    throw new Error(`Output path escapes allowed directory (${baseAbs}): ${userPath}`);
  }

  // Verify candidate (if it exists, including broken symlinks) and all existing
  // ancestors up to baseAbs stay within baseAbs after symlink resolution.
  let cur = candidate;
  while (true) {
    let exists = false;
    let isDir = false;
    try {
      const st = lstatSync(cur);
      exists = true;
      isDir = st.isDirectory();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new Error(`Cannot inspect path segment (${cur}): ${(err as Error).message}`);
      }
    }

    if (exists) {
      let realCur: string;
      try {
        realCur = realpathSync(cur);
      } catch (err) {
        throw new Error(`Refusing to use dangling symlink or unreadable path (${cur}): ${(err as Error).message}`);
      }
      const allowEqual = cur !== candidate;
      if (!isWithin(baseAbs, realCur, allowEqual)) {
        throw new Error(`Output path resolves via symlink outside allowed directory (${baseAbs}): ${userPath}`);
      }
      if (cur === candidate && isDir) {
        throw new Error(`Output path points to an existing directory: ${userPath}`);
      }
    }

    if (cur === baseAbs) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (opts.allowedExts && opts.allowedExts.length > 0) {
    const allowed = opts.allowedExts.map(e => e.toLowerCase());
    const ext = extname(candidate).toLowerCase();
    if (!allowed.includes(ext)) {
      throw new Error(
        `Disallowed file extension '${ext || "(none)"}'. Allowed: ${allowed.join(", ")}`,
      );
    }
  }

  return candidate;
}

/**
 * Resolve an input directory and verify its realpath lies inside at least one
 * of `allowedRoots` using separator-safe boundary checks.
 */
export function resolveAllowedInputDir(inputDir: string, allowedRoots: string[]): string {
  if (typeof inputDir !== "string" || inputDir.trim() === "") {
    throw new Error("Input directory must be a non-empty string.");
  }
  if (inputDir.includes("\0")) {
    throw new Error("Input directory must not contain null bytes.");
  }
  if (!existsSync(inputDir)) {
    throw new Error(`Input directory not found: ${inputDir}`);
  }

  const realDir = realpathSync(inputDir);
  if (!statSync(realDir).isDirectory()) {
    throw new Error(`Input path is not a directory: ${inputDir}`);
  }

  for (const root of allowedRoots) {
    if (!root || !existsSync(root)) continue;
    const rootAbs = realpathSync(root);
    if (isWithin(rootAbs, realDir, true)) {
      return realDir;
    }
  }

  throw new Error(`Input directory is outside allowed roots: ${inputDir}`);
}
