import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import type { Ed25519Signer } from "../src/redemption/ports/ed25519-signer.js";
import { RedemptionDependencyMonitor } from "../src/redemption/services/dependency-monitor.js";
import { AlertManager } from "../src/shared/observability/alert-manager.js";
import type { AlertSink, OperationalAlert } from "../src/shared/observability/alert-sink.js";
import type { RpcEndpointStatus } from "../src/shared/stellar/rpc-pool.js";

class MemoryAlertSink implements AlertSink {
  readonly values: OperationalAlert[] = [];

  async send(alert: OperationalAlert): Promise<void> {
    this.values.push(alert);
  }
}

class FakeRpcHealth {
  healthy = false;

  statuses(): RpcEndpointStatus[] {
    return [
      {
        url: "https://rpc.example.test/soroban/rpc",
        healthy: this.healthy,
        failures: this.healthy ? 0 : 2,
        lastError: this.healthy ? null : "unavailable",
        lastSuccessAt: this.healthy ? new Date(1_000).toISOString() : null,
        lastFailureAt: this.healthy ? null : new Date(1_000).toISOString(),
        cooldownUntil: this.healthy ? null : new Date(Date.now() + 30_000).toISOString(),
      },
    ];
  }

  async probeAll(): Promise<RpcEndpointStatus[]> {
    return this.statuses();
  }
}

describe("redemption dependency monitoring", () => {
  it("records dependency risk and emits incident recovery transitions", async () => {
    const readRpc = new FakeRpcHealth();
    const submitRpc = new FakeRpcHealth();
    let signerReady = false;
    let exposureLatched = true;
    let unresolvedRecords = 2;
    const signer: Ed25519Signer = {
      publicKey: Keypair.random().publicKey(),
      async assertReady() {
        if (!signerReady) throw new Error("offline");
      },
      async signDigest() {
        throw new Error("not used");
      },
    };
    const metrics = new RedemptionMetrics("testnet", 1n);
    const sink = new MemoryAlertSink();
    const logger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const alerts = new AlertManager(sink, logger as never, 0);
    const monitor = new RedemptionDependencyMonitor({
      readRpcPool: readRpc,
      submitRpcPool: submitRpc,
      signer,
      metrics,
      alerts,
      intervalMs: 1_000,
      unresolvedAlertAfterMs: 0,
      recoveryRisk: () => ({ unresolvedRecords, exposureLatched }),
      logger,
    });

    await monitor.poll();
    expect(sink.values.map((alert) => alert.incidentKey)).toEqual([
      "read-rpc-unavailable",
      "submit-rpc-unavailable",
      "signer-unavailable",
      "unresolved-recovery-records",
      "inventory-exposure",
    ]);
    let output = await metrics.registry.metrics();
    expect(output).toContain('lucent_redemption_rpc_healthy{role="read"');
    expect(output).toContain("lucent_redemption_signer_ready 0");
    expect(output).toContain("lucent_redemption_unresolved_recovery_records 2");
    expect(output).toContain("lucent_redemption_exposure_latched 1");

    readRpc.healthy = true;
    submitRpc.healthy = true;
    signerReady = true;
    exposureLatched = false;
    unresolvedRecords = 0;
    await monitor.poll();
    expect(sink.values.slice(5)).toHaveLength(5);
    expect(sink.values.slice(5).every((alert) => alert.recovery === true)).toBe(true);
    output = await metrics.registry.metrics();
    expect(output).toContain("lucent_redemption_signer_ready 1");
    expect(output).toContain("lucent_redemption_exposure_latched 0");
  });

  it("alerts on unresolved records only after the confirmation window", async () => {
    const readRpc = new FakeRpcHealth();
    readRpc.healthy = true;
    let now = 1_000;
    let unresolvedRecords = 1;
    const metrics = new RedemptionMetrics("testnet", 1n);
    const sink = new MemoryAlertSink();
    const logger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const monitor = new RedemptionDependencyMonitor({
      readRpcPool: readRpc,
      metrics,
      alerts: new AlertManager(sink, logger as never, 0, () => now),
      intervalMs: 1_000,
      unresolvedAlertAfterMs: 10_000,
      recoveryRisk: () => ({ unresolvedRecords, exposureLatched: false }),
      logger,
      clock: () => now,
    });

    await monitor.poll();
    now = 10_999;
    await monitor.poll();
    expect(sink.values).toEqual([]);
    now = 11_000;
    await monitor.poll();
    expect(sink.values).toEqual([
      expect.objectContaining({
        incidentKey: "unresolved-recovery-records",
      }),
    ]);
    expect(sink.values[0]?.recovery).toBeUndefined();
    unresolvedRecords = 0;
    await monitor.poll();
    expect(sink.values.at(-1)).toMatchObject({
      incidentKey: "unresolved-recovery-records",
      recovery: true,
    });
  });
});
