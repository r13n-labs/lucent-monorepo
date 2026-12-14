import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Guards the four-size type scale (xs, sm, md, lg) defined once in src/index.css.
const SRC = join(import.meta.dirname, "..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(tsx?|css)$/.test(name) && !name.endsWith(".test.ts") ? [path] : [];
  });
}

const SOURCES = files(SRC).map((path) => ({ path, text: readFileSync(path, "utf8") }));

describe("type scale", () => {
  it("uses no default Tailwind size utilities or arbitrary text sizes", () => {
    const bad = /(?<![\w-])(?:[\w-]+:)*text-(?:base|[2-9]?xl|\[\s*-?[\d.]+(?:px|r?em|pt|%|vw|vh|ch)\s*\])(?![\w-])/;
    const hits = SOURCES.filter(({ text }) => bad.test(text)).map(({ path }) => path);
    expect(hits).toEqual([]);
  });

  it("declares font-size only as var(--text-xs|sm|md|lg)", () => {
    const decl = /font-size\s*:\s*([^;}]+)/g;
    const allowed = /^var\(--text-(?:xs|sm|md|lg)\)$/;
    const hits: string[] = [];
    for (const { path, text } of SOURCES) {
      for (const [, value] of text.matchAll(decl)) {
        if (!allowed.test(value!.trim())) hits.push(`${path}: ${value!.trim()}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("uses text-xs only in the badge primitive", () => {
    // xs is reserved for compact pills (status badges, the Updated pill), which get it from Badge.
    const allowed = new Set([join(SRC, "components/ui/badge.tsx")]);
    const hits = SOURCES.filter(({ path, text }) => /(?<![\w-])text-xs(?![\w-])/.test(text) && !allowed.has(path)).map(
      ({ path }) => path,
    );
    expect(hits).toEqual([]);
  });

  it("has no inline font-size styles", () => {
    const hits = SOURCES.filter(({ text }) => /fontSize/.test(text)).map(({ path }) => path);
    expect(hits).toEqual([]);
  });
});
