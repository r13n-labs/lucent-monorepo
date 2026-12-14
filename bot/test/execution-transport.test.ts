import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { buildApi } from "../src/liquidation/observability/api.js";
import { StellarLiquidationExecutor } from "../src/liquidation/stellar/liquidation-executor.js";
import { buildRedemptionApi } from "../src/redemption/observability/api.js";
import { StellarRedemptionExecutor } from "../src/redemption/stellar/redemption-executor.js";
import { isRpcThrottleError } from "../src/shared/stellar/rpc-failure.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import type { RpcRequestObserver } from "../src/shared/stellar/rpc-server.js";
import { buildTtlApi } from "../src/ttl/observability/api.js";
import { StellarTtlRenewalExecutor } from "../src/ttl/stellar/renewal-executor.js";
import { FakeSorobanRpc } from "./fake-soroban-rpc.js";
import { MAINNET_PASSPHRASE } from "./rpc-budget-harness.js";
import { liquidationRig, redemptionRig, ttlRig, withFake } from "./rpc-budget-scenarios.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const THROTTLED = { status: 429, headers: { "retry-after": "30" } } as const;
const READY_REASON = "submit rpc rate limited (backing off)";

/** A submit pool as the entrypoints build it, on the fake RPC, with a clock the test moves. */
function submitPool(
  fake: FakeSorobanRpc,
  observer: RpcRequestObserver,
  clock: { now: number },
): RpcPool {
  return new RpcPool(
    [fake.url],
    {},
    {
      clock: () => clock.now,
      throttle: { baseMs: 2_000, maxMs: 60_000, random: () => 0 },
      observer,
      trackTransportHealth: true,
    },
  );
}

const newClock = () => ({ now: Date.UTC(2026, 10, 25, 10, 0, 0) });

describe("execution clients share their endpoint's transport state", () => {
  it("liquidation: a 429 on the executor's signer-balance read shows in the next readiness", async () => {
    await withFake(async (rpc, directory) => {
      const rig = liquidationRig(rpc, directory);
      try {
        const clock = newClock();
        const pool = submitPool(rpc, rig.metrics.rpcRequests.observer("submit"), clock);
        const executor = new StellarLiquidationExecutor({
          deployment: { ...rig.config.deployment, submitRpcUrl: rpc.url },
          sourceKeypair: null,
          submitHeaders: {},
          feePolicy: {
            minimumInclusionFee: rig.config.runtime.minimumInclusionFeeStroops,
            percentile: rig.config.runtime.inclusionFeePercentile,
            multiplierBps: rig.config.runtime.inclusionFeeMultiplierBps,
            flatIncrement: rig.config.runtime.inclusionFeeFlatStroops,
            maximumTransactionFee: rig.config.runtime.maximumTransactionFeeStroops,
          },
          transactionTimeoutSeconds: rig.config.runtime.transactionTimeoutSeconds,
          authLedgerTtl: rig.config.runtime.authLedgerTtl,
          submitRpcPool: pool,
        });
        const app = buildApi({
          config: rig.config,
          store: rig.store,
          reader: rig.reader,
          metrics: rig.metrics,
          rpcPool: rig.pool,
          submitRpcPool: pool,
        });
        const account = Keypair.random().publicKey();

        rpc.failure = THROTTLED;
        const refused = await executor.getSignerBalance(account).catch((error: unknown) => error);
        expect(isRpcThrottleError(refused)).toBe(true);
        expect(rpc.requests).toHaveLength(1); // the real 429 reached the provider
        expect(refused).toBeInstanceOf(Error);
        rpc.failure = null;

        // Immediately, with no probe in between: the gate is closed and readiness says so.
        const ready = await app.inject({ method: "GET", url: "/health/ready" });
        expect(ready.json().reasons).toContain(READY_REASON);
        expect(ready.json().reasons).not.toContain("rpc rate limited (backing off)");
        // A further read is refused locally: it sends nothing.
        const sent = rpc.requests.length;
        const again = await executor.getSignerBalance(account).catch((error: unknown) => error);
        expect(isRpcThrottleError(again)).toBe(true);
        expect(rpc.requests.length).toBe(sent);
        // The counters see the executor's traffic, in the submit role.
        const metrics = (await app.inject({ method: "GET", url: "/metrics" })).body;
        expect(metrics).toMatch(
          /lucent_rpc_requests_total\{[^}]*role="submit"[^}]*method="getLedgerEntries"[^}]*outcome="http_429"\} 1/,
        );
        expect(metrics).toMatch(
          /lucent_rpc_requests_total\{[^}]*role="submit"[^}]*outcome="backoff"\} 1/,
        );
        expect(metrics).toMatch(/lucent_rpc_rate_limited\{[^}]*role="submit"[^}]*\} 1/);
        expect(pool.statuses()[0]?.throttle?.state).toBe("rate_limited");
        await app.close();
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });

  it("redemption: a 429 on the executor shows in the next readiness", async () => {
    await withFake(async (rpc, directory) => {
      const rig = redemptionRig(rpc, directory);
      const clock = newClock();
      const pool = submitPool(rpc, rig.metrics.rpcRequests.observer("submit"), clock);
      const executor = new StellarRedemptionExecutor({
        deployment: { ...rig.config.deployment, submitRpcUrl: rpc.url },
        signer: null,
        sourcePublicKey: Keypair.random().publicKey(),
        submitHeaders: {},
        feePolicy: {
          minimumInclusionFee: rig.config.runtime.minimumInclusionFeeStroops,
          percentile: rig.config.runtime.inclusionFeePercentile,
          multiplierBps: rig.config.runtime.inclusionFeeMultiplierBps,
          flatIncrement: rig.config.runtime.inclusionFeeFlatStroops,
          maximumTransactionFee: rig.config.runtime.maximumTransactionFeeStroops,
        },
        transactionTimeoutSeconds: rig.config.runtime.transactionTimeoutSeconds,
        authLedgerTtl: rig.config.runtime.authLedgerTtl,
        submitRpcPool: pool,
      });
      const app = buildRedemptionApi({
        config: rig.config,
        monitor: rig.monitor,
        reader: rig.reader,
        metrics: rig.metrics,
        rpcPool: rig.pool,
        submitRpcPool: pool,
      });
      rpc.failure = THROTTLED;
      await expect(executor.getSignerBalance()).rejects.toThrow();
      rpc.failure = null;

      const ready = await app.inject({ method: "GET", url: "/health/ready" });
      expect(ready.json().reasons).toContain(READY_REASON);
      const sent = rpc.requests.length;
      await expect(executor.getSignerBalance()).rejects.toThrow(/RPC rate limited/);
      expect(rpc.requests.length).toBe(sent);
      // A status poll refused by the closed gate is "unknown, retry later": it throws, so a caller
      // can never read it as "not found" (here an attempt long past its expiry), and it sends nothing.
      await expect(
        executor.resolveOnce({
          state: "Submitted",
          transactionHash: "ab".repeat(32),
          sourceAccount: Keypair.random().publicKey(),
          sourceSequence: 5n,
          maxTime: 1n,
        }),
      ).rejects.toThrow(/RPC rate limited/);
      expect(rpc.requests.length).toBe(sent);
      const metrics = (await app.inject({ method: "GET", url: "/metrics" })).body;
      expect(metrics).toMatch(
        /lucent_redemption_rpc_requests_total\{[^}]*role="submit"[^}]*outcome="http_429"\} 1/,
      );
      await app.close();
    });
  });

  it("ttl: a 429 on the executor shows in the next readiness", async () => {
    await withFake(async (rpc, directory) => {
      const rig = ttlRig(rpc, directory);
      try {
        const clock = newClock();
        const pool = submitPool(rpc, rig.metrics.rpcRequests.observer("submit"), clock);
        const executor = new StellarTtlRenewalExecutor({
          deployment: { ...rig.config.deployment, submitRpcUrl: rpc.url },
          signer: null,
          sourcePublicKey: Keypair.random().publicKey(),
          submitHeaders: {},
          feePolicy: {
            minimumInclusionFee: rig.config.runtime.minimumInclusionFeeStroops,
            percentile: rig.config.runtime.inclusionFeePercentile,
            multiplierBps: rig.config.runtime.inclusionFeeMultiplierBps,
            flatIncrement: rig.config.runtime.inclusionFeeFlatStroops,
            maximumTransactionFee: rig.config.runtime.maximumTransactionFeeStroops,
          },
          transactionTimeoutSeconds: rig.config.runtime.transactionTimeoutSeconds,
          submitRpcTimeoutMs: rig.config.runtime.submitRpcTimeoutMs,
          submitRpcPool: pool,
        });
        const control = {
          paused: false,
          policyFingerprint: null,
          lastAction: "test",
          updatedAt: new Date(0).toISOString(),
        };
        const app = buildTtlApi({
          config: {
            ...rig.config,
            runtime: { ...rig.config.runtime, operatorToken: "operator-token-for-the-test-only" },
          },
          service: rig.service,
          metrics: rig.metrics,
          rpcPool: rig.pool,
          submitRpcPool: pool,
          signer: { assertReady: async () => undefined },
          automation: {
            status: () => ({ paused: false, policyReady: true, policyBlockers: [] }),
            listHistory: () => [],
            pause: () => control,
            resume: () => control,
          },
        });
        rpc.failure = THROTTLED;
        await expect(executor.getSignerBalance()).rejects.toThrow();
        rpc.failure = null;

        const ready = await app.inject({ method: "GET", url: "/health/ready" });
        expect(ready.json().reasons).toContain(READY_REASON);
        const sent = rpc.requests.length;
        await expect(executor.getSignerBalance()).rejects.toThrow(/RPC rate limited/);
        expect(rpc.requests.length).toBe(sent);
        const metrics = (await app.inject({ method: "GET", url: "/metrics" })).body;
        expect(metrics).toMatch(
          /lucent_ttl_rpc_requests_total\{[^}]*role="submit"[^}]*outcome="http_429"\} 1/,
        );
        await app.close();
      } finally {
        rig.store.close();
      }
    });
  });

  it("hands out the endpoint's own client and reflects its transport failures in health", async () => {
    const rpc = new FakeSorobanRpc(MAINNET_PASSPHRASE);
    await rpc.start();
    closers.push(() => rpc.stop());
    const pool = submitPool(rpc, () => undefined, newClock());
    const server = pool.serverFor(rpc.url);
    expect(pool.serverFor(rpc.url)).toBe(server);
    expect(() => pool.serverFor("https://other.example.org/")).toThrow(/no endpoint/);

    // Failures of a client that is not the pool's own operations still count against health.
    rpc.failure = { status: 500 };
    await expect(server.getHealth()).rejects.toThrow();
    expect(pool.statuses()[0]?.healthy).toBe(true);
    await expect(server.getHealth()).rejects.toThrow();
    expect(pool.statuses()[0]?.healthy).toBe(false);
    rpc.failure = null;
    await server.getHealth();
    expect(pool.statuses()[0]?.healthy).toBe(true);
  });
});
