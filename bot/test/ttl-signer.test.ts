import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import type { TtlSigningIntent } from "../src/ttl/ports/ttl-signer.js";
import {
  LocalTtlSigner,
  TtlSignerProtocolError,
  TtlUnixSocketSigner,
} from "../src/ttl/stellar/ttl-signer.js";

function intent(keypair: Keypair, digest: Buffer): TtlSigningIntent {
  return {
    kind: "transaction",
    purpose: "lucent-ttl-renewal",
    sourceAccount: keypair.publicKey(),
    networkPassphrase: "Standalone Network ; February 2017",
    unsignedEnvelopeXdr: "AAAA",
    transactionHash: digest.toString("hex"),
    sourceSequence: "1",
    feeStroops: "1000",
    minTime: "0",
    maxTime: "2000000000",
    extendTo: 1000,
    readOnlyLedgerKeys: ["AAAA"],
  };
}

describe("TTL signing adapters", () => {
  it("binds local signatures to the exact TTL intent", async () => {
    const keypair = Keypair.random();
    const signer = new LocalTtlSigner(keypair);
    const digest = Buffer.alloc(32, 7);
    const signature = await signer.signDigest(digest, intent(keypair, digest));
    expect(keypair.verify(digest, signature)).toBe(true);
    await expect(
      signer.signDigest(digest, {
        ...intent(keypair, digest),
        extendTo: 999,
        transactionHash: "00".repeat(32),
      }),
    ).rejects.toThrow(/does not match/);
  });

  it("checks external signer health and binds request/response identity", async () => {
    const keypair = Keypair.random();
    let signingIntent: TtlSigningIntent | null = null;
    const signer = new TtlUnixSocketSigner({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-ttl/signer.sock",
      timeoutMs: 1_000,
      transport: async (request) => {
        if (request.path === "/v1/health") {
          return {
            statusCode: 200,
            body: Buffer.from(
              JSON.stringify({ version: 1, status: "ready", publicKey: keypair.publicKey() }),
            ),
          };
        }
        const parsed = JSON.parse(request.body.toString("utf8")) as {
          version: number;
          requestId: string;
          publicKey: string;
          digestHex: string;
          intent: TtlSigningIntent;
        };
        signingIntent = parsed.intent;
        return {
          statusCode: 200,
          body: Buffer.from(
            JSON.stringify({
              version: parsed.version,
              requestId: parsed.requestId,
              publicKey: parsed.publicKey,
              digestHex: parsed.digestHex,
              signatureBase64: keypair
                .sign(Buffer.from(parsed.digestHex, "hex"))
                .toString("base64"),
            }),
          ),
        };
      },
    });
    await expect(signer.assertReady()).resolves.toBeUndefined();
    const digest = Buffer.alloc(32, 9);
    const signature = await signer.signDigest(digest, intent(keypair, digest));
    expect(keypair.verify(digest, signature)).toBe(true);
    expect(signingIntent).toMatchObject({
      purpose: "lucent-ttl-renewal",
      extendTo: 1000,
      readOnlyLedgerKeys: ["AAAA"],
    });
  });

  it("rejects malformed external signer responses", async () => {
    const keypair = Keypair.random();
    const signer = new TtlUnixSocketSigner({
      publicKey: keypair.publicKey(),
      socketPath: "/run/lucent-ttl/signer.sock",
      timeoutMs: 1_000,
      transport: async () => ({ statusCode: 200, body: Buffer.from("{}") }),
    });
    await expect(signer.assertReady()).rejects.toBeInstanceOf(TtlSignerProtocolError);
    const digest = Buffer.alloc(32, 3);
    await expect(signer.signDigest(digest, intent(keypair, digest))).rejects.toBeInstanceOf(
      TtlSignerProtocolError,
    );
  });
});
