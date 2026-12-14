import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

// Fails if bot/ contains a .mjs or .cjs file (see AGENTS.md, "JavaScript and TypeScript").
// The package root is derived from this file's location, so the working directory does not matter.

// The single permitted exception: a tool config file that only accepts .mjs/.cjs. Each entry is a
// path relative to the bot/ package root, with forward slashes. Every entry MUST carry a one-line
// comment in the file itself saying why the extension is required (AGENTS.md). Empty today.
export const ALLOWED_PATHS: ReadonlySet<string> = new Set<string>([]);

const forbiddenExtension = /\.(mjs|cjs)$/i;
const generatedDirs = new Set([".git", "node_modules", "dist", "target", "coverage", "data"]);

export type FileKind = "directory" | "other";

/** Pure decision: does this package-relative path break the rule? */
export function isForbidden(path: string, allowed: ReadonlySet<string> = ALLOWED_PATHS): boolean {
  const normalized = path.split(sep).join("/");
  return forbiddenExtension.test(normalized) && !allowed.has(normalized);
}

/**
 * Pure decision over a listing. Only files are matched: a path that is a directory (a real one, a
 * symlink to one, or a submodule checkout) is skipped even if its name ends in .mjs/.cjs. A path
 * whose kind cannot be determined (for example a tracked file missing from the work tree, or a
 * dangling symlink) is treated as a file.
 */
export function findOffenders(
  paths: readonly string[],
  kindOf: (path: string) => FileKind,
  allowed: ReadonlySet<string> = ALLOWED_PATHS,
): string[] {
  return paths.filter((path) => isForbidden(path, allowed) && kindOf(path) !== "directory");
}

function kindOnDisk(root: string): (path: string) => FileKind {
  return (path) => {
    try {
      // stat follows symlinks, so a symlink to a directory is a directory.
      return statSync(join(root, path)).isDirectory() ? "directory" : "other";
    } catch {
      return "other";
    }
  };
}

type GitState = "absent" | "no-work-tree" | "work-tree";

function errorText(error: unknown): string {
  const stderr = (error as { stderr?: string | Buffer }).stderr;
  return `${stderr ?? ""}`.trim() || (error instanceof Error ? error.message : String(error));
}

// "absent": the git executable is missing. "no-work-tree": git says the directory is not inside a
// repository. "work-tree": it is. Any other failure (permissions, dubious ownership, a broken
// repository) throws rather than silently weakening the check.
function gitState(root: string, env: NodeJS.ProcessEnv): GitState {
  try {
    const output = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return output.trim() === "true" ? "work-tree" : "no-work-tree";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    if (/not a git repository/i.test(errorText(error))) return "no-work-tree";
    throw new Error(`cannot determine whether ${root} is in a git work tree: ${errorText(error)}`);
  }
}

// Tracked files are always checked, in any directory. Untracked files are checked too, except
// those git ignores (generated trees such as node_modules, dist and Rust target directories).
function listWithGit(root: string, env: NodeJS.ProcessEnv): string[] {
  try {
    const output = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."],
      {
        cwd: root,
        encoding: "utf8",
        env,
        maxBuffer: Infinity,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return output.split("\0").filter(Boolean);
  } catch (error) {
    throw new Error(`git ls-files failed inside a work tree: ${errorText(error)}`);
  }
}

// Fallback when git or a work tree is unavailable (for example in the Docker build context):
// walk the file system and skip generated trees only. Directories, including symlinks to
// directories, are never matched and symlinks are not followed.
function listWithWalk(root: string, directory: string = root): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!generatedDirs.has(entry.name)) files.push(...listWithWalk(root, path));
    } else {
      files.push(relative(root, path));
    }
  }
  return files;
}

export interface CheckResult {
  root: string;
  checked: number;
  offenders: string[];
}

/** Checks the package at `root`. Throws if the file listing cannot be trusted. */
export function checkExtensions(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  allowed: ReadonlySet<string> = ALLOWED_PATHS,
): CheckResult {
  const state = gitState(root, env);
  const files = state === "work-tree" ? listWithGit(root, env) : listWithWalk(root);
  return {
    root,
    checked: files.length,
    offenders: findOffenders(files, kindOnDisk(root), allowed),
  };
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, "..");
  try {
    const { checked, offenders } = checkExtensions(root);
    if (offenders.length > 0) {
      console.error(
        ".mjs/.cjs files are not allowed in bot/; use .ts or .js (see AGENTS.md; a justified " +
          "exception goes in ALLOWED_PATHS in scripts/check-extensions.ts):",
      );
      for (const file of offenders) console.error(`  ${file}`);
      process.exit(1);
    }
    console.log(`check:extensions ok (${checked} files under ${root})`);
  } catch (error) {
    console.error(`check:extensions failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
