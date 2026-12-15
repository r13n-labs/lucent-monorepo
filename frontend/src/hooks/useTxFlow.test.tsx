// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NETWORK_CHANGED_ERROR, useTxFlow } from "./useTxFlow.ts";

const protocol = { address: "owner", config: { fingerprint: "testnet" }, beginTx: vi.fn() };
const settle = vi.fn();
const submit = vi.fn();
vi.mock("@/state/protocol.tsx", () => ({ useProtocol: () => protocol }));
vi.mock("@/adapters/transactions.ts", () => ({ submitAssembled: (value: unknown) => submit(value) }));
vi.mock("@/lib/tx-toast.ts", () => Object.fromEntries(["dismissSimulation", "toastConfirmed", "toastConfirming", "toastDuplicateSubmit",
  "toastFailed", "toastSimulationFailed", "toastSimulationReady", "toastSimulating", "toastSubmitted"]
  .map((name) => [name, vi.fn()])));

afterEach(cleanup);
beforeEach(() => {
  protocol.config = { fingerprint: "testnet" };
  protocol.address = "owner";
  protocol.beginTx.mockReset().mockReturnValue(settle);
  settle.mockReset();
  submit.mockReset().mockResolvedValue({ hash: "h", result: 1 });
});

const setup = () => renderHook(() => useTxFlow(async () => {}, ["test"]));
const simulate = (hook: ReturnType<typeof setup>) =>
  act(() => hook.result.current.simulate(async () => ({ result: 1 }) as never));

describe("useTxFlow", () => {
  it("refuses to sign after the network changed since simulation", async () => {
    const hook = setup();
    await simulate(hook);
    protocol.config = { fingerprint: "mainnet" };
    hook.rerender();
    await act(async () => { await hook.result.current.confirm(); });
    expect(submit).not.toHaveBeenCalled();
    expect(protocol.beginTx).not.toHaveBeenCalled();
    expect(hook.result.current.state.error).toBe(NETWORK_CHANGED_ERROR);
  });
  it("discards a late simulation even when an edit is undone", async () => {
    const hook = renderHook((amount) => useTxFlow(async () => {}, ["borrow", amount]), {
      initialProps: "10",
    });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let done!: Promise<boolean>;
    act(() => {
      done = hook.result.current.simulate(async () => {
        await pending;
        return { result: 10, signAndSend: vi.fn() };
      });
    });
    hook.rerender("20");
    hook.rerender("10");
    await act(async () => {
      finish();
      expect(await done).toBe(false);
    });
    expect(hook.result.current.state.phase).toBe("edit");
    await act(async () => { await hook.result.current.confirm(); });
    expect(submit).not.toHaveBeenCalled();
  });

  it("discards a review when the connected wallet changes", async () => {
    const hook = setup();
    await simulate(hook);
    protocol.address = "another owner";
    hook.rerender();
    expect(hook.result.current.state.phase).toBe("edit");
    await act(async () => { await hook.result.current.confirm(); });
    expect(submit).not.toHaveBeenCalled();
  });

  it("consumes a simulation before a second click can submit it", async () => {
    const hook = setup();
    await simulate(hook);
    await act(async () => {
      await Promise.all([hook.result.current.confirm(), hook.result.current.confirm()]);
    });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("holds the network lock for the whole submission and releases it", async () => {
    const hook = setup();
    await simulate(hook);
    await act(async () => { await hook.result.current.confirm(); });
    expect(submit).toHaveBeenCalledOnce();
    expect(protocol.beginTx).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledOnce();
  });
  it("releases the lock when submission fails", async () => {
    submit.mockRejectedValue(new Error("rejected in wallet"));
    const hook = setup();
    await simulate(hook);
    await act(async () => { await hook.result.current.confirm(); });
    expect(settle).toHaveBeenCalledOnce();
  });
});
