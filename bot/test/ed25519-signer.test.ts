import { randomBytes } from "node:crypto";

import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import type {
  Ed25519Signer,
  Ed25519SigningIntent,
} from "../src/redemption/ports/ed25519-signer.js";
import {
  SignerProtocolError,
  UnixSocketEd25519Signer,
  type UnixSocketSignerTransport,
  authorizeSorobanEntryVerified,
  signDigestVerified,
  transactionSigningIntent,
} from "../src/redemption/stellar/ed25519-signer.js";

function transactionIntent(
  publicKey: string,
  digest: Buffer,
): Extract<Ed25519SigningIntent, { kind: "transaction" }> {
  return {
    kind: "transaction",
    purpose: "lucent-redemption",
    sourceAccount: publicKey,
    networkPassphrase: Networks.TESTNET,
    unsignedEnvelopeXdr: "AAAA",
    transactionHash: digest.toString("hex"),
    sourceSequence: "123",
    feeStroops: "1000",
    minTime: "0",
    maxTime: "2000000000",
  };
}

function responseTransport(
  createResponse: (request: Record<string, unknown>) => Record<string, unknown> | Buffer,
): UnixSocketSignerTransport {
  return async ({ body, method, path }) => {
    expect(method).toBe("POST");
    expect(path).toBe("/v1/sign/ed25519");
    const request = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    const response = createResponse(request);
    return {
      statusCode: 200,
      body: Buffer.isBuffer(response) ? response : Buffer.from(JSON.stringify(response)),
    };
  };
}

describe("Ed25519 signer boundary", () => {
  it("binds external signer readiness to the configured public key", async () => {
    const keypair = Keypair.random();
    let observedBody: Buffer | undefined;
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: async ({ body, method, path }) => {
        observedBody = body;
        expect(method).toBe("GET");
        expect(path).toBe("/v1/health");
        return {
          statusCode: 200,
          body: Buffer.from(
            JSON.stringify({
              version: 1,
              status: "ready",
              publicKey: keypair.publicKey(),
            }),
          ),
        };
      },
    });

    await expect(signer.assertReady()).resolves.toBeUndefined();
    expect(observedBody).toHaveLength(0);
  });

  it("rejects a ready sidecar that reports a different key", async () => {
    const configured = Keypair.random().publicKey();
    const signer = new UnixSocketEd25519Signer({
      publicKey: configured,
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: async () => ({
        statusCode: 200,
        body: Buffer.from(
          JSON.stringify({
            version: 1,
            status: "ready",
            publicKey: Keypair.random().publicKey(),
          }),
        ),
      }),
    });

    await expect(signer.assertReady()).rejects.toThrow(/does not match configuration/);
  });

  it("derives signer policy metadata from the exact unsigned envelope", () => {
    const keypair = Keypair.random();
    const transaction = new TransactionBuilder(new Account(keypair.publicKey(), "122"), {
      fee: "271",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "999" }))
      .setTimebounds(10, 2_000_000_000)
      .build();
    const intent = transactionSigningIntent(transaction, "aquarius-buy-star-usd", {
      sourceAccount: keypair.publicKey(),
      sourceSequence: "123",
      feeStroops: "271",
      minTime: "10",
      maxTime: "2000000000",
    });

    expect(intent).toMatchObject({
      purpose: "aquarius-buy-star-usd",
      sourceAccount: keypair.publicKey(),
      networkPassphrase: Networks.TESTNET,
      unsignedEnvelopeXdr: transaction.toXDR(),
      transactionHash: transaction.hash().toString("hex"),
      sourceSequence: "123",
      feeStroops: "271",
      minTime: "10",
      maxTime: "2000000000",
    });
  });

  it("rejects any assembled-envelope metadata drift before asking the signer", () => {
    const keypair = Keypair.random();
    const transaction = new TransactionBuilder(new Account(keypair.publicKey(), "122"), {
      fee: "271",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "999" }))
      .setTimebounds(10, 2_000_000_000)
      .build();

    expect(() =>
      transactionSigningIntent(transaction, "lucent-redemption", {
        sourceAccount: keypair.publicKey(),
        sourceSequence: "124",
        feeStroops: "271",
        minTime: "10",
        maxTime: "2000000000",
      }),
    ).toThrow(/does not match prepared signing metadata/);
  });

  it("routes Soroban address authorization through the verified signer intent", async () => {
    const keypair = Keypair.random();
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
    const rootInvocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(contractId).toScAddress(),
          functionName: "redeem_collateral",
          args: [],
        }),
      ),
      subInvocations: [],
    });
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: Address.fromString(keypair.publicKey()).toScAddress(),
          nonce: xdr.Int64.fromString("42"),
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation,
    });
    let observedIntent: Ed25519SigningIntent | undefined;
    const signer: Ed25519Signer = {
      publicKey: keypair.publicKey(),
      async assertReady() {},
      async signDigest(digest, intent) {
        observedIntent = intent;
        return keypair.sign(digest);
      },
    };

    const authorized = await authorizeSorobanEntryVerified(signer, entry, 1_234, Networks.TESTNET);

    expect(observedIntent).toMatchObject({
      kind: "soroban-authorization",
      purpose: "lucent-redemption",
      sourceAccount: keypair.publicKey(),
      networkPassphrase: Networks.TESTNET,
      signatureExpirationLedger: 1_234,
    });
    expect(
      (observedIntent as Extract<Ed25519SigningIntent, { kind: "soroban-authorization" }>)
        .authorizationHash,
    ).toMatch(/^[a-f0-9]{64}$/);
    const credentials = authorized.credentials().address();
    expect(credentials.signatureExpirationLedger()).toBe(1_234);
    expect(credentials.signature().switch().name).toBe("scvVec");
  });

  it("accepts only a response bound to the exact request, digest, and public key", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    let observedRequest: Record<string, unknown> | undefined;
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: responseTransport((request) => {
        observedRequest = request;
        return {
          version: 1,
          requestId: request.requestId,
          publicKey: request.publicKey,
          digestHex: request.digestHex,
          signatureBase64: keypair
            .sign(Buffer.from(String(request.digestHex), "hex"))
            .toString("base64"),
        };
      }),
    });
    const intent = transactionIntent(keypair.publicKey(), digest);
    const signature = await signDigestVerified(signer, digest, intent);
    expect(keypair.verify(digest, signature)).toBe(true);
    expect(observedRequest).toMatchObject({
      version: 1,
      publicKey: keypair.publicKey(),
      digestHex: digest.toString("hex"),
      intent,
    });
    expect(observedRequest?.requestId).toEqual(expect.any(String));
  });

  it("rejects a response for a different request", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: responseTransport((request) => ({
        version: 1,
        requestId: "different-request",
        publicKey: request.publicKey,
        digestHex: request.digestHex,
        signatureBase64: keypair
          .sign(Buffer.from(String(request.digestHex), "hex"))
          .toString("base64"),
      })),
    });
    await expect(
      signDigestVerified(signer, digest, transactionIntent(keypair.publicKey(), digest)),
    ).rejects.toThrow(/does not match its request/);
  });

  it("rejects replaying a response from an earlier signing request", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    let firstResponse: Record<string, unknown> | undefined;
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: responseTransport((request) => {
        firstResponse ??= {
          version: 1,
          requestId: request.requestId,
          publicKey: request.publicKey,
          digestHex: request.digestHex,
          signatureBase64: keypair
            .sign(Buffer.from(String(request.digestHex), "hex"))
            .toString("base64"),
        };
        return firstResponse;
      }),
    });
    const intent = transactionIntent(keypair.publicKey(), digest);

    await expect(signDigestVerified(signer, digest, intent)).resolves.toHaveLength(64);
    await expect(signDigestVerified(signer, digest, intent)).rejects.toThrow(
      /does not match its request/,
    );
  });

  it("fails closed on an explicit sidecar denial", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: async () => ({ statusCode: 403, body: Buffer.alloc(0) }),
    });

    await expect(
      signer.signDigest(digest, transactionIntent(keypair.publicKey(), digest)),
    ).rejects.toThrow(/HTTP 403/);
  });

  it("rejects non-canonical signatures before cryptographic verification", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: responseTransport((request) => ({
        version: 1,
        requestId: request.requestId,
        publicKey: request.publicKey,
        digestHex: request.digestHex,
        signatureBase64: "AA==",
      })),
    });
    await expect(
      signer.signDigest(digest, transactionIntent(keypair.publicKey(), digest)),
    ).rejects.toThrow(/malformed Ed25519 signature/);
  });

  it("rejects a malformed or cryptographically invalid signature", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    const signer: Ed25519Signer = {
      publicKey: keypair.publicKey(),
      async assertReady() {},
      async signDigest() {
        return Buffer.alloc(64);
      },
    };
    await expect(
      signDigestVerified(signer, digest, transactionIntent(keypair.publicKey(), digest)),
    ).rejects.toThrow(/does not verify/);
  });

  it("rejects an intent that does not commit to the requested digest", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    const signer: Ed25519Signer = {
      publicKey: keypair.publicKey(),
      async assertReady() {},
      async signDigest(value) {
        return keypair.sign(value);
      },
    };
    const intent = transactionIntent(keypair.publicKey(), digest);
    intent.transactionHash = "00".repeat(32);
    await expect(signDigestVerified(signer, digest, intent)).rejects.toThrow(/hash does not match/);
  });

  it("bounds external signer response size", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 1_000,
      transport: responseTransport(() => Buffer.alloc(9 * 1_024)),
    });
    await expect(
      signer.signDigest(digest, transactionIntent(keypair.publicKey(), digest)),
    ).rejects.toThrow(/size limit/);
  });

  it("times out instead of retrying an unavailable signer response", async () => {
    const keypair = Keypair.random();
    const digest = randomBytes(32);
    let calls = 0;
    let observedSignal: AbortSignal | undefined;
    const signer = new UnixSocketEd25519Signer({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-redemption/signer.sock",
      timeoutMs: 250,
      transport: async ({ signal }) => {
        calls += 1;
        observedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    await expect(
      signer.signDigest(digest, transactionIntent(keypair.publicKey(), digest)),
    ).rejects.toBeInstanceOf(SignerProtocolError);
    expect(calls).toBe(1);
    expect(observedSignal?.aborted).toBe(true);
  });
});
