import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { NormalizedBranch } from "../src/liquidation/config/types.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { OperatorCommandService } from "../src/liquidation/services/operator-command-service.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { createTroveSnapshot } from "../src/shared/domain/precision.js";
import { branch, policy } from "./helpers.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

class FakeReader implements LucentReader {
  async readBranchPolicy(_branch: NormalizedBranch): Promise<BranchPolicy> {
    return policy;
  }

  async readSortedTroveIds(_branch: NormalizedBranch, _maxNodes: number): Promise<SortedTroveIds> {
    return { ids: [1], declaredSize: 1n };
  }

  async readLatestTrove(_branch: NormalizedBranch, troveId: number) {
    return {
      id: troveId,
      status: "Active" as const,
      entireCollateral: 50n,
      entireDebt: 100n,
      annualInterestRate: 1n,
      updatedAt: 1n,
    };
  }
}

describe("operator command service", () => {
  it("serves read commands and restricts restart to an explicit chat allowlist", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-command-test-"));
    directories.push(directory);
    const store = new SqliteStore(join(directory, "state.sqlite"));
    store.registerBranch(branch, "fingerprint");
    const reader = new FakeReader();
    const snapshot = createTroveSnapshot({
      branchId: branch.id,
      trove: await reader.readLatestTrove(branch, 1),
      price: policy.effectivePrice,
      minimumCollateralRatio: policy.risk.minimumCollateralRatio,
      warningRatioBps: 11_000n,
      sourceLedger: policy.ledger,
    });
    store.saveReconciliation({
      branch,
      policy,
      compatibility: "read-compatible",
      troves: [snapshot],
      reconciledAt: new Date().toISOString(),
    });
    store.commitEventPage({
      branchId: branch.id,
      checkpoint: { cursor: "cursor", ledger: policy.ledger },
      events: [],
      update: null,
    });
    const restartBranch = vi.fn(async () => true);
    const commands = new OperatorCommandService(
      [branch],
      ["admin-chat"],
      reader,
      store,
      { restartBranch },
      11_000n,
    );

    expect((await commands.handle("reader", "/trove 1")).text).toContain("trove #1");
    expect((await commands.handle("reader", "/troves")).text).toContain("liquidatable=1");
    expect((await commands.handle("reader", "/price")).text).toContain(
      `price=${policy.effectivePrice}`,
    );
    expect((await commands.handle("reader", "/status")).text).toContain("ready=true");
    expect((await commands.handle("reader", "/restart")).text).toContain("not authorized");
    expect((await commands.handle("admin-chat", "/restart")).text).toContain("restart accepted");
    expect(restartBranch).toHaveBeenCalledWith(branch.id);
    store.close();
  });

  it("returns a branch picker when a command is ambiguous", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-command-picker-"));
    directories.push(directory);
    const store = new SqliteStore(join(directory, "state.sqlite"));
    const second = { ...branch, id: "xlm-2", name: "Lucent XLM 2" };
    store.registerBranch(branch, "fingerprint");
    store.registerBranch(second, "fingerprint");
    const result = await new OperatorCommandService(
      [branch, second],
      [],
      new FakeReader(),
      store,
      { restartBranch: async () => true },
      11_000n,
    ).handle("reader", "/status");

    expect(result).toMatchObject({
      branchChoices: ["xlm", "xlm-2"],
      pendingCommand: "/status",
    });
    store.close();
  });
});
