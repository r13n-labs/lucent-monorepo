import { rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dirname, "..");
const distPath = resolve(repositoryRoot, "dist");

if (dirname(distPath) !== repositoryRoot || basename(distPath) !== "dist") {
  throw new Error(`refusing to remove unexpected build path: ${distPath}`);
}

rmSync(distPath, { recursive: true, force: true });
