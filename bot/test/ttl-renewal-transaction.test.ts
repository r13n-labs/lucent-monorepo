import { resolve } from "node:path";

import {
  Account,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  rpc,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import type { TtlRenewalAttempt } from "../src/ttl/domain/renewal-attempt.js";
import {
  StellarTtlRenewalExecutor,
  assertRenewalTransactionScope,
  assertTtlTargetBelowNetworkMaximum,
} from "../src/ttl/stellar/renewal-executor.js";
import { LocalTtlSigner } from "../src/ttl/stellar/ttl-signer.js";

const deployment = loadDeploymentManifest(
  resolve(import.meta.dirname, "fixtures/local-deployment.json"),
  {
    environment: "local",
    rpcUrls: [],
    submitRpcUrl: null,
    networkPassphrase: null,
    horizonUrl: null,
  },
);

describe("TTL renewal transaction safety", () => {
  it("requires the requested extension to remain strictly below the network maximum", () => {
    expect(() => assertTtlTargetBelowNetworkMaximum(999, 1_000)).not.toThrow();
    expect(() => assertTtlTargetBelowNetworkMaximum(1_000, 1_000)).toThrow(/below network maximum/);
    expect(() => assertTtlTargetBelowNetworkMaximum(1_001, 1_000)).toThrow(/below network maximum/);
  });

  it("accepts only the exact single-operation read-only footprint", () => {
    const signer = Keypair.random();
    const key = new Contract(deployment.nativeXlmSac).getFootprint();
    const transaction = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
      fee: "100",
      networkPassphrase: deployment.networkPassphrase,
    })
      .setSorobanData(new SorobanDataBuilder().setReadOnly([key]).setReadWrite([]).build())
      .addOperation(Operation.extendFootprintTtl({ extendTo: 1_000 }))
      .setTimebounds(0, 2_000_000_000)
      .build();
    const expected = {
      sourceAccount: signer.publicKey(),
      networkPassphrase: deployment.networkPassphrase,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      totalFee: 100n,
      extendTo: 1_000,
      ledgerKeys: [key.toXDR("base64")],
      signatureCount: 0,
    };
    expect(() => assertRenewalTransactionScope(transaction, expected)).not.toThrow();
    expect(() =>
      assertRenewalTransactionScope(transaction, { ...expected, extendTo: 1_001 }),
    ).toThrow(/scope changed/);

    const readWrite = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
      fee: "100",
      networkPassphrase: deployment.networkPassphrase,
    })
      .setSorobanData(new SorobanDataBuilder().setReadOnly([]).setReadWrite([key]).build())
      .addOperation(Operation.extendFootprintTtl({ extendTo: 1_000 }))
      .setTimebounds(0, 2_000_000_000)
      .build();
    expect(() => assertRenewalTransactionScope(readWrite, expected)).toThrow(/read-only/);

    const archivedData = new SorobanDataBuilder().setReadOnly([key]).setReadWrite([]).build();
    archivedData.ext(
      new xdr.SorobanTransactionDataExt(
        1,
        new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: [0] }),
      ),
    );
    const autoRestore = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
      fee: "100",
      networkPassphrase: deployment.networkPassphrase,
    })
      .setSorobanData(archivedData)
      .addOperation(Operation.extendFootprintTtl({ extendTo: 1_000 }))
      .setTimebounds(0, 2_000_000_000)
      .build();
    expect(() => assertRenewalTransactionScope(autoRestore, expected)).toThrow(
      /must not automatically restore archived entries/,
    );
  });

  it("binds local signatures to the complete renewal intent", async () => {
    const keypair = Keypair.random();
    const signer = new LocalTtlSigner(keypair);
    const digest = Buffer.alloc(32, 7);
    const intent = {
      kind: "transaction" as const,
      purpose: "lucent-ttl-renewal" as const,
      sourceAccount: keypair.publicKey(),
      networkPassphrase: deployment.networkPassphrase,
      unsignedEnvelopeXdr: "AAAA",
      transactionHash: digest.toString("hex"),
      sourceSequence: "1",
      feeStroops: "100",
      minTime: "0",
      maxTime: "1",
      extendTo: 1_000,
      readOnlyLedgerKeys: ["AAAA"],
    };
    const signature = await signer.signDigest(digest, intent);
    expect(keypair.verify(digest, signature)).toBe(true);
    await expect(
      signer.signDigest(digest, { ...intent, transactionHash: "00".repeat(32) }),
    ).rejects.toThrow(/does not match/);
  });
});

afterEach(() => vi.restoreAllMocks());

describe("TTL submission diagnostics", () => {
  it.each([
    {
      result: xdr.TransactionResultResult.txFailed([
        xdr.OperationResult.opInner(
          xdr.OperationResultTr.extendFootprintTtl(
            xdr.ExtendFootprintTtlResult.extendFootprintTtlResourceLimitExceeded(),
          ),
        ),
      ]),
      summary: "txFailed/opInner/extendFootprintTtl/extendFootprintTtlResourceLimitExceeded",
    },
    {
      result: xdr.TransactionResultResult.txFailed([xdr.OperationResult.opBadAuth()]),
      summary: "txFailed/opBadAuth",
    },
    { result: xdr.TransactionResultResult.txBadSeq(), summary: "txBadSeq" },
  ])("retains $summary in the submission record", async ({ result, summary }) => {
    const signer = Keypair.random();
    const key = new Contract(deployment.nativeXlmSac).getFootprint();
    const transaction = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
      fee: "100",
      networkPassphrase: deployment.networkPassphrase,
    })
      .setSorobanData(new SorobanDataBuilder().setReadOnly([key]).setReadWrite([]).build())
      .addOperation(Operation.extendFootprintTtl({ extendTo: 1000 }))
      .setTimebounds(0, 2_000_000_000)
      .build();
    transaction.sign(signer);
    const hash = transaction.hash().toString("hex");
    vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue({
      status: "ERROR",
      hash,
      latestLedger: 100,
      latestLedgerCloseTime: 1,
      errorResult: new xdr.TransactionResult({
        feeCharged: xdr.Int64.fromString("100"),
        result,
        ext: new xdr.TransactionResultExt(0),
      }),
    });
    const executor = new StellarTtlRenewalExecutor({
      deployment,
      sourcePublicKey: signer.publicKey(),
      signer: null,
      submitHeaders: {},
      feePolicy: {
        minimumInclusionFee: 100n,
        percentile: null,
        multiplierBps: 10000n,
        flatIncrement: 0n,
        maximumTransactionFee: 10000n,
      },
      transactionTimeoutSeconds: 60,
      submitRpcTimeoutMs: 1000,
    });
    const response = await executor.submit({
      sourceAccount: signer.publicKey(),
      signedEnvelopeXdr: transaction.toXDR(),
      transactionHash: hash,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      totalFee: 100n,
      extendTo: 1000,
      ledgerKeys: [key.toXDR("base64")],
    } as TtlRenewalAttempt);
    expect(response.errorResult).toBe(summary);
    expect(JSON.parse(response.responseJson).errorResult).toBe(summary);
  });
});
