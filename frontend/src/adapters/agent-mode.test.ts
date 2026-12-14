import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  Account,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

import { getLocalSigner, setLocalSigner } from "./active-signer.ts";
import {
  agentStorageKey,
  clearAgentSession,
  restoreAgentMode,
} from "./agent-persistence.ts";
import { isAgentModeAllowed } from "./agent-mode-gate.ts";
import {
  agentSignerFromSecret,
  createAgentSigner,
  createPersistedAgentSigner,
} from "./agent-signer.ts";

describe("agent mode gating", () => {
  it("allows agent mode only on the local network while DEV is on", () => {
    expect(isAgentModeAllowed({ flags: { local_network: true } })).toBe(true);
    expect(isAgentModeAllowed({ flags: { local_network: false } })).toBe(false);
  });
});

describe("createAgentSigner", () => {
  it("signs a transaction envelope with the session keypair and does not return a secret", async () => {
    const passphrase = Networks.STANDALONE;
    const signer = createAgentSigner(passphrase);
    expect(signer.publicKey.startsWith("G")).toBe(true);
    expect(Object.keys(signer).sort()).toEqual([
      "kind",
      "publicKey",
      "signAuthEntry",
      "signTransaction",
    ]);
    expect(JSON.stringify({ kind: signer.kind, publicKey: signer.publicKey })).not.toMatch(
      /"S[A-Z0-9]{55}"/,
    );

    const account = new Account(signer.publicKey, "0");
    const unsigned = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: passphrase,
    })
      .addOperation(Operation.setOptions({}))
      .setTimeout(30)
      .build();

    const { signedTxXdr, signerAddress } = await signer.signTransaction(unsigned.toXDR(), {
      networkPassphrase: passphrase,
      address: signer.publicKey,
    });
    expect(signerAddress).toBe(signer.publicKey);
    const signed = TransactionBuilder.fromXDR(signedTxXdr, passphrase);
    expect(signed.signatures).toHaveLength(1);
  });

  it("round-trips a persisted secret into the same public key", () => {
    const passphrase = Networks.STANDALONE;
    const created = createPersistedAgentSigner(passphrase);
    const restored = agentSignerFromSecret(created.secret, passphrase);
    expect(restored.publicKey).toBe(created.signer.publicKey);
  });
});

describe("agent mode localStorage persistence", () => {
  const network = "standalone-test";
  const storageKey = agentStorageKey(network);
  const memory = new Map<string, string>();

  beforeEach(() => {
    memory.clear();
    const localStorage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
      removeItem: (key: string) => {
        memory.delete(key);
      },
      clear: () => memory.clear(),
      key: (index: number) => [...memory.keys()][index] ?? null,
      get length() {
        return memory.size;
      },
    };
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage },
    });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: localStorage,
    });
  });

  afterEach(() => {
    setLocalSigner(null);
    memory.clear();
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "localStorage");
  });

  it("restores a saved agent signer and clears it on stop", async () => {
    const passphrase = Networks.STANDALONE;
    const created = createPersistedAgentSigner(passphrase);
    globalThis.localStorage.setItem(
      storageKey,
      JSON.stringify({ secret: created.secret, network }),
    );

    const config = {
      network: { name: network, passphrase },
      flags: { local_network: true },
    } as never;

    const restored = await restoreAgentMode(config);
    expect(restored).toBe(created.signer.publicKey);
    expect(getLocalSigner()?.publicKey).toBe(created.signer.publicKey);

    clearAgentSession(network);
    expect(getLocalSigner()).toBeNull();
    expect(globalThis.localStorage.getItem(storageKey)).toBeNull();
    expect(await restoreAgentMode(config)).toBeNull();
  });
});
