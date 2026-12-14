import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_INSTRUCTION_LEEWAY,
  sanitizeCliDiagnostics,
  stellarInvokeArgv,
} from "./cli-invoke.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(resolve(HERE, "cli-invoke.ts"), "utf8");

describe("instruction leeway", () => {
  it("pads mutation invokes and not view invokes", () => {
    const send = stellarInvokeArgv({
      sourceIdentity: "e2e-borrower_a",
      contractId: "C" + "A".repeat(55),
      method: "adjust_trove",
      args: ["--request", "{}"],
      send: true,
    });
    expect(send).toContain("--instruction-leeway");
    expect(send).toContain(DEFAULT_INSTRUCTION_LEEWAY);
    const view = stellarInvokeArgv({
      sourceIdentity: "e2e-borrower_a",
      contractId: "C" + "A".repeat(55),
      method: "latest_trove",
      args: ["--trove_id", "1"],
      send: false,
    });
    expect(view).not.toContain("--instruction-leeway");
  });
});

describe("cli invoke retry policy", () => {
  it("does not contain a generic whole-command mutation retry loop", () => {
    expect(SOURCE).not.toMatch(/attempts\s*=\s*opts\.send === false \? 1 : 3/);
    expect(SOURCE).not.toMatch(/for \(let attempt = 1;/);
    expect(SOURCE).toMatch(/do not resubmit/);
  });
});

describe("sanitizeCliDiagnostics", () => {
  it("strips stellar CLI emoji so truncated GHA logs cannot split a surrogate", () => {
    const raw =
      "ℹ️  Simulating transaction…\n🌎 Sending transaction…\n❌ error: trapped";
    const cleaned = sanitizeCliDiagnostics(raw);
    expect(cleaned).not.toMatch(/[\uD800-\uDFFF]/);
    expect(cleaned).toContain("Simulating transaction");
    expect(cleaned).toContain("Sending transaction");
    expect(cleaned).toContain("error: trapped");
    expect(cleaned).not.toContain("🌎");
    expect(cleaned).not.toContain("❌");
  });

  it("drops an unpaired high surrogate like GHA truncated at index 1018", () => {
    const truncated = "x".repeat(1018) + "\uD83C";
    const cleaned = sanitizeCliDiagnostics(truncated);
    expect(cleaned).not.toMatch(/[\uD800-\uDFFF]/);
    expect(cleaned.length).toBe(1018);
  });
});
