import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import { describe, expect, it } from "vitest";

const sourceRoot = resolve(import.meta.dirname, "../src");
const featureAreas = new Set(["liquidation", "redemption", "ttl"]);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = resolve(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolute);
    return entry.name.endsWith(".ts") ? [absolute] : [];
  });
}

function sourceArea(file: string): string {
  return relative(sourceRoot, file).split(sep)[0] ?? "";
}

function relativeImports(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(/(?:from\s*|import\s*\(\s*|import\s*)(?:"|')(\.{1,2}\/[^"']+)/g)]
    .map((match) => match[1])
    .filter((specifier): specifier is string => specifier !== undefined);
}

describe("source architecture boundaries", () => {
  it("keeps shared and feature modules independent", () => {
    const violations: string[] = [];

    for (const importer of sourceFiles(sourceRoot)) {
      const importerArea = sourceArea(importer);
      if (importerArea === "entrypoints") continue;

      for (const specifier of relativeImports(importer)) {
        const target = resolve(dirname(importer), specifier.replace(/\.js$/, ".ts"));
        const targetArea = sourceArea(target);
        const sharedImportsFeature = importerArea === "shared" && featureAreas.has(targetArea);
        const featureImportsFeature =
          featureAreas.has(importerArea) &&
          featureAreas.has(targetArea) &&
          importerArea !== targetArea;

        if (sharedImportsFeature || featureImportsFeature) {
          violations.push(
            `${relative(sourceRoot, importer)} imports ${relative(sourceRoot, target)}`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
