import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { AlertManager } from "../src/shared/observability/alert-manager.js";
import type { AlertSink, OperationalAlert } from "../src/shared/observability/alert-sink.js";
import type { RpcEndpointStatus } from "../src/shared/stellar/rpc-pool.js";
import { TtlMetrics } from "../src/ttl/observability/metrics.js";
import type { TtlSigner } from "../src/ttl/ports/ttl-signer.js";
import { TtlDependencyMonitor } from "../src/ttl/services/dependency-monitor.js";

class MemoryAlertSink implements AlertSink {
  readonly values: OperationalAlert[] = [];
  async send(alert: OperationalAlert): Promise<void> {
    this.values.push(alert);
  }
}

class FakeRpcHealth {
  healthy = false;
  async probeAll(): Promise<RpcEndpointStatus[]> {
    return [
      {
        url: "https://rpc.example.test/soroban/rpc",
        healthy: this.healthy,
        failures: this.healthy ? 0 : 2,
        lastError: this.healthy ? null : "unavailable",
        lastSuccessAt: this.healthy ? new Date().toISOString() : null,
        lastFailureAt: this.healthy ? null : new Date().toISOString(),
        cooldownUntil: null,
      },
    ];
  }
}

describe("TTL dependency monitoring", () => {
  it("alerts on RPC, signer, and recovery failures and emits recovery transitions", async () => {
    const readRpc = new FakeRpcHealth();
    const submitRpc = new FakeRpcHealth();
    let signerReady = false;
    let signerBalance = 10n;
    let unresolved = 1;
    const signer: TtlSigner = {
      publicKey: Keypair.random().publicKey(),
      async assertReady() {
        if (!signerReady) throw new Error("offline");
      },
      async signDigest() {
        throw new Error("not used");
      },
    };
    const sink = new MemoryAlertSink();
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const metrics = new TtlMetrics("testnet");
    const monitor = new TtlDependencyMonitor({
      readRpcPool: readRpc,
      submitRpcPool: submitRpc,
      signer,
      signerBalance: async () => signerBalance,
      minimumSignerBalanceStroops: 100n,
      readRpcQuorum: 1,
      intervalMs: 1_000,
      unresolvedAlertAfterMs: 0,
      unresolvedAttempts: () => unresolved,
      metrics,
      alerts: new AlertManager(sink, logger as never, 0),
      logger,
    });

    await monitor.poll();
    expect(sink.values.map((alert) => alert.incidentKey)).toEqual([
      "read-rpc-quorum",
      "submit-rpc",
      "signer",
      "signer-balance",
      "unresolved-attempt",
    ]);
    let output = await metrics.registry.metrics();
    expect(output).toContain("lucent_ttl_signer_ready 0");
    expect(output).toContain("lucent_ttl_unresolved_attempts 1");

    readRpc.healthy = true;
    submitRpc.healthy = true;
    signerReady = true;
    signerBalance = 200n;
    unresolved = 0;
    await monitor.poll();
    expect(sink.values.slice(5)).toHaveLength(5);
    expect(sink.values.slice(5).every((alert) => alert.recovery === true)).toBe(true);
    output = await metrics.registry.metrics();
    expect(output).toContain("lucent_ttl_signer_ready 1");
    expect(output).toContain("lucent_ttl_unresolved_attempts 0");
    expect(output).toContain("lucent_ttl_read_rpc_quorum_ready 1");
    expect(output).toContain("lucent_ttl_signer_balance_stroops 200");
    expect(output).toContain("lucent_ttl_signer_balance_ready 1");
  });
});
