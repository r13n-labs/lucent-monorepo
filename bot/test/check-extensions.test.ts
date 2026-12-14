import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { checkExtensions, findOffenders, isForbidden } from "../scripts/check-extensions.js";

const botRoot = resolve(import.meta.dirname, "..");
const script = resolve(botRoot, "scripts/check-extensions.ts");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "check-ext-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd,
    stdio: "ignore",
  });
}

function write(root: string, path: string, content = ""): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isForbidden / findOffenders", () => {
  it("matches .mjs and .cjs case-insensitively", () => {
    for (const name of ["a.mjs", "a.cjs", "a.MJS", "src/a.CjS"]) {
      expect(isForbidden(name)).toBe(true);
    }
    for (const name of ["a.ts", "a.js", "a.mjs.ts", "mjs", "a.json"]) {
      expect(isForbidden(name)).toBe(false);
    }
  });

  it("ignores directories but flags files and unknown kinds", () => {
    const kind = (path: string) => (path === "dir.mjs" ? "directory" : "other");
    expect(findOffenders(["dir.mjs", "file.cjs", "ok.ts"], kind)).toEqual(["file.cjs"]);
  });

  it("permits only explicitly allowlisted paths", () => {
    const allowed = new Set(["tool.config.mjs"]);
    expect(isForbidden("tool.config.mjs", allowed)).toBe(false);
    expect(isForbidden("other.config.mjs", allowed)).toBe(true);
  });
});

describe("checkExtensions", () => {
  it("passes a clean tree", () => {
    const root = tempDir();
    git(root, "init", "-q");
    write(root, "src/a.ts");
    write(root, "b.js");
    expect(checkExtensions(root).offenders).toEqual([]);
  });

  it("fails tracked files in directories named target and data, in any case", () => {
    const root = tempDir();
    git(root, "init", "-q");
    write(root, "target/x.mjs");
    write(root, "data/y.cjs");
    write(root, "src/Z.MJS");
    git(root, "add", "-A");
    expect(checkExtensions(root).offenders.sort()).toEqual([
      "data/y.cjs",
      "src/Z.MJS",
      "target/x.mjs",
    ]);
  });

  it("does not flag an ordinary directory or a symlink to a directory named x.mjs", () => {
    const root = tempDir();
    git(root, "init", "-q");
    write(root, "x.mjs/inner.ts");
    mkdirSync(join(root, "real"));
    symlinkSync("real", join(root, "link.cjs"), "dir");
    git(root, "add", "-A");
    expect(checkExtensions(root).offenders).toEqual([]);
  });

  it("flags a symlink to a file", () => {
    const root = tempDir();
    git(root, "init", "-q");
    write(root, "real.ts");
    symlinkSync("real.ts", join(root, "link.mjs"));
    expect(checkExtensions(root).offenders).toEqual(["link.mjs"]);
  });

  it("does not flag a submodule path ending in .mjs", () => {
    const root = tempDir();
    const sub = tempDir();
    git(sub, "init", "-q");
    write(sub, "f.ts");
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "init");
    git(root, "init", "-q");
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor.mjs");
    expect(checkExtensions(root).offenders).toEqual([]);
  });

  it("fails closed when git cannot list inside a work tree (invalid index)", () => {
    const root = tempDir();
    git(root, "init", "-q");
    write(root, "a.ts");
    write(root, "bad.index", "not an index");
    const env = { ...process.env, GIT_INDEX_FILE: join(root, "bad.index") };
    expect(() => checkExtensions(root, env)).toThrow(/git ls-files failed/);
    expect(() => checkExtensions(root, { ...process.env, GIT_INDEX_FILE: "/dev/null" })).toThrow(
      /git ls-files failed/,
    );
  });

  it("walks the file system when the directory is not in a work tree", () => {
    const root = tempDir();
    write(root, "src/a.CJS");
    write(root, "node_modules/p/b.mjs");
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() };
    expect(checkExtensions(root, env).offenders).toEqual(["src/a.CJS"]);
  });

  it("walks the file system when git is not installed", () => {
    const root = tempDir();
    write(root, "a.mjs");
    const env = { ...process.env, PATH: "/nonexistent" };
    expect(checkExtensions(root, env).offenders).toEqual(["a.mjs"]);
  });
});

describe("check-extensions command", () => {
  function run(cwd: string): string {
    return execFileSync(
      process.execPath,
      ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, script],
      {
        cwd,
        encoding: "utf8",
      },
    );
  }

  it("checks bot/ from the repository root and from a subdirectory", () => {
    for (const cwd of [resolve(botRoot, ".."), resolve(botRoot, "src"), botRoot]) {
      expect(run(cwd)).toContain(`files under ${botRoot})`);
    }
  });
});
