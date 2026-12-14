import { spawnSync } from "node:child_process";
import {
  cpSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const BOT = resolve(import.meta.dirname, "..");
const provenance = JSON.parse(
  readFileSync(resolve(BOT, "src/shared/stellar/generated/provenance.json"), "utf8"),
);
const pins = JSON.parse(readFileSync(resolve(BOT, "config/stack-pins.json"), "utf8"));

const testnet = JSON.parse(readFileSync(resolve(BOT, "../deployments/testnet-xlm.json"), "utf8"));

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** A synthetic Lucent checkout: only the two files the validator reads. */
function lucentTree(options: {
  commit: string | null;
  artifacts?: Record<string, string>;
}): string {
  const root = mkdtempSync(join(tmpdir(), "lucent-tree-"));
  directories.push(root);
  mkdirSync(join(root, "deployments"));
  mkdirSync(join(root, "e2e"));
  const deployment: Record<string, unknown> = {
    artifacts: options.artifacts ?? testnet.artifacts,
  };
  if (options.commit !== null) deployment.source = { git_commit: options.commit };
  writeFileSync(join(root, "deployments/testnet-xlm.json"), JSON.stringify(deployment));
  writeFileSync(
    join(root, "e2e/package-lock.json"),
    JSON.stringify({
      packages: { "node_modules/@stellar/stellar-sdk": { version: provenance.e2e_stellar_sdk } },
    }),
  );
  return root;
}

function validate(env: Record<string, string>, cwd = BOT) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/validate-provenance.ts"],
    {
      cwd,
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const SUCCESS = "stack pins and generated-binding provenance verified";

describe("validate-provenance with an explicit Lucent checkout (fail closed)", () => {
  it("passes without a checkout", () => {
    const result = validate({});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(SUCCESS);
  });

  it.each([
    ["missing artifacts", undefined],
    ["corrupt hash", { ...provenance.artifacts, branch_manager: "0".repeat(64) }],
  ])("rejects binding provenance with %s without a Lucent checkout", (_, artifacts) => {
    const root = mkdtempSync(join(tmpdir(), "bot-provenance-"));
    directories.push(root);
    for (const path of [
      "scripts/validate-provenance.ts",
      "src/shared/stellar/generated",
      "src/shared/stellar/supported-contracts.ts",
      "config",
      "package.json",
      "package-lock.json",
      "Dockerfile",
      "deploy/quickstart.testnet-limits.override.yml",
    ]) {
      cpSync(join(BOT, path), join(root, path), { recursive: true });
    }
    symlinkSync(join(BOT, "node_modules"), join(root, "node_modules"), "dir");
    writeFileSync(
      join(root, "src/shared/stellar/generated/provenance.json"),
      JSON.stringify({ ...provenance, artifacts }),
    );
    const result = validate({}, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("generated binding branch_manager hash");
    expect(result.stdout).not.toContain(SUCCESS);
  });

  it("passes and compares the artifact hashes when the checkout is at the pinned commit", () => {
    const result = validate({
      LUCENT_REPO_PATH: lucentTree({ commit: pins.lucent_source_commit }),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(SUCCESS);
  });

  it("proves hashes are compared: a differing hash at the pinned commit fails", () => {
    const result = validate({
      LUCENT_REPO_PATH: lucentTree({
        commit: pins.lucent_source_commit,
        artifacts: { ...testnet.artifacts, branch_manager: "0".repeat(64) },
      }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("testnet branch_manager hash");
    expect(result.stdout).not.toContain(SUCCESS);
  });

  it("fails on a commit mismatch and never prints a success line", () => {
    const result = validate({
      LUCENT_REPO_PATH: lucentTree({ commit: "5af12d1".padEnd(40, "0") }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Lucent testnet deployment source commit");
    expect(result.stdout).toBe("");
  });

  it("fails when the deployment has no source commit", () => {
    const result = validate({ LUCENT_REPO_PATH: lucentTree({ commit: null }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("received missing");
    expect(result.stdout).toBe("");
  });

  it.each([
    ["a mismatched commit", "5af12d1".padEnd(40, "0")],
    ["a missing commit", null],
  ])(
    "opt-in informational run with %s exits 0 but says hashes were NOT verified",
    (_name, commit) => {
      const result = validate({
        LUCENT_REPO_PATH: lucentTree({ commit }),
        LUCENT_PROVENANCE_ALLOW_UNVERIFIED_HASHES: "1",
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("WARNING: testnet artifact hashes");
      expect(result.stderr).toContain("NOT verified");
      expect(result.stdout).toContain("testnet artifact hashes NOT verified");
      expect(result.stdout).not.toContain(SUCCESS);
    },
  );

  it("the opt-in does not excuse a hash mismatch at the pinned commit", () => {
    const result = validate({
      LUCENT_REPO_PATH: lucentTree({
        commit: pins.lucent_source_commit,
        artifacts: { ...testnet.artifacts, trove_manager: "0".repeat(64) },
      }),
      LUCENT_PROVENANCE_ALLOW_UNVERIFIED_HASHES: "1",
    });
    expect(result.status).toBe(1);
  });

  it("the opt-in does not excuse other provenance failures", () => {
    const tree = lucentTree({ commit: "f".repeat(40) });
    writeFileSync(
      join(tree, "e2e/package-lock.json"),
      JSON.stringify({ packages: { "node_modules/@stellar/stellar-sdk": { version: "1.0.0" } } }),
    );
    const result = validate({
      LUCENT_REPO_PATH: tree,
      LUCENT_PROVENANCE_ALLOW_UNVERIFIED_HASHES: "1",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });
});
