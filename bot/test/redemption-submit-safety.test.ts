import { resolve } from "node:path";

import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { LocalKeypairEd25519Signer } from "../src/redemption/stellar/ed25519-signer.js";
import { StellarRedemptionExecutor } from "../src/redemption/stellar/redemption-executor.js";
import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";

describe("redemption submission safety", () => {
  it("rejects a persisted envelope/hash mismatch before contacting the RPC", async () => {
    const deployment = loadDeploymentManifest(
      resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      {
        environment: "local",
        rpcUrls: ["http://127.0.0.1:1/soroban/rpc"],
        submitRpcUrl: "http://127.0.0.1:1/soroban/rpc",
        networkPassphrase: null,
        horizonUrl: null,
      },
    );
    const keypair = Keypair.random();
    const transaction = new TransactionBuilder(new Account(keypair.publicKey(), "0"), {
      fee: "100",
      networkPassphrase: deployment.networkPassphrase,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "1" }))
      .setTimeout(30)
      .build();
    transaction.sign(keypair);
    const executor = new StellarRedemptionExecutor({
      deployment,
      signer: new LocalKeypairEd25519Signer(keypair),
      submitHeaders: {},
      feePolicy: {
        minimumInclusionFee: 100n,
        percentile: null,
        multiplierBps: 10_000n,
        flatIncrement: 0n,
        maximumTransactionFee: 1_000_000n,
      },
      transactionTimeoutSeconds: 120,
      authLedgerTtl: 100,
    });

    await expect(executor.submit(transaction.toXDR(), "00".repeat(32))).rejects.toThrow(
      /envelope does not match its transaction hash/,
    );
  });
});
