import { Err, Ok } from "@stellar/stellar-sdk/contract";
import { describe, expect, it, vi } from "vitest";

import type { SanitizedDeployment } from "@/config/types.ts";

const { from } = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock("@stellar/stellar-sdk/contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@stellar/stellar-sdk/contract")>()),
  Client: { from },
}));
vi.mock("./wallet.ts", () => ({ signAuthEntry: vi.fn(), signTransactionXdr: vi.fn() }));
vi.mock("./network.ts", () => ({ browserRpcUrl: () => "https://rpc.test" }));

import { assembleMethod, ContractViewError, viewMethod } from "./clients.ts";

const config = {
  network: { rpc_url: "https://rpc.test", passphrase: "Test SDF Network ; September 2015" },
} as SanitizedDeployment;

const HOST_ERROR =
  "HostError: Error(Contract, #7)\n\nEvent log (newest first):\n" +
  '   1: [Diagnostic Event] contract:CBM, topics:[error, Error(Contract, #7)], data:["contract call failed", price, []]';

describe("viewMethod", () => {
  it("throws ContractViewError with the host log when simulation returns Err", async () => {
    from.mockResolvedValueOnce({
      redemption_price: async () => ({
        result: new Err({ message: "" }),
        simulation: { error: HOST_ERROR },
      }),
    });

    const error = await viewMethod(config, "CBM_ERR", "redemption_price").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ContractViewError);
    expect((error as ContractViewError).message).toBe(
      "redemption_price reverted with Error(Contract, #7)",
    );
    expect((error as ContractViewError).hostError).toBe(HOST_ERROR);
  });

  it("returns successful results unchanged", async () => {
    const ok = new Ok(5n);
    from.mockResolvedValueOnce({ total_debt: async () => ({ result: ok }) });

    await expect(viewMethod(config, "CBM_OK", "total_debt")).resolves.toBe(ok);
  });
});

describe("assembleMethod", () => {
  it("fails a simulation the contract rejects instead of offering it for signing", async () => {
    from.mockResolvedValueOnce({
      close_trove: async () => ({ result: new Err({ message: "" }), simulation: { error: HOST_ERROR }, signAndSend: vi.fn() }),
    });
    await expect(assembleMethod(config, "CBM_W", "G", "close_trove", {})).rejects.toThrow(
      "close_trove reverted with Error(Contract, #7)");
  });

  it("does not treat a failed network receipt with a hash as a successful open", async () => {
    from.mockResolvedValueOnce({
      open_trove: async () => ({
        result: new Ok({ id: 8 }),
        signAndSend: async () => ({ getTransactionResponse: { status: "FAILED", txHash: "failed" } }),
      }),
    });
    const tx = await assembleMethod(config, "OPEN", "OWNER", "open_trove", {});
    await expect(tx.signAndSend()).rejects.toThrow(/did not confirm/);
  });

  it("returns an accepted simulation", async () => {
    const ok = new Ok(1n);
    from.mockResolvedValueOnce({ open_trove: async () => ({ result: ok, signAndSend: vi.fn() }) });
    await expect(assembleMethod(config, "CBM_W2", "G", "open_trove", {})).resolves.toMatchObject({ result: ok });
  });
});
