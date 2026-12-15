// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LatestTroveView } from "@/adapters/query.ts";
import { VaultActionPanel } from "@/components/protocol/VaultActionPanel.tsx";
import { TOKEN_UNIT as unit, RATE_SCALE as scale } from "@/domain/precision.ts";
import { OpenVaultPage } from "./OpenVaultPage.tsx";
import { StabilityPoolPage } from "./StabilityPoolPage.tsx";
import { RedeemPage } from "./RedeemPage.tsx";

const mock = vi.hoisted(() => ({
  submit: vi.fn(), navigate: vi.fn(), remember: vi.fn(), close: vi.fn(),
  adjust: vi.fn(), provide: vi.fn(), withdraw: vi.fn(), claim: vi.fn(), open: vi.fn(), redeem: vi.fn(),
}));
vi.mock("react-router", () => ({ useNavigate: () => mock.navigate }));
vi.mock("@/adapters/known-vaults.ts", () => ({ rememberVault: mock.remember }));
vi.mock("@/adapters/transactions.ts", () => ({
  submitAssembled: mock.submit, simulateOpenVault: mock.open,
  simulateCloseVault: mock.close, simulateAdjustVault: mock.adjust, simulateRedeem: mock.redeem,
  simulateSpProvide: mock.provide, simulateSpWithdraw: mock.withdraw, simulateSpClaimCollateral: mock.claim,
}));
vi.mock("@/lib/tx-toast.ts", () => Object.fromEntries([
  "dismissSimulation", "toastConfirmed", "toastConfirming", "toastDuplicateSubmit", "toastFailed",
  "toastSimulationFailed", "toastSimulationReady", "toastSimulating", "toastSubmitted",
].map((name) => [name, vi.fn()])));
vi.mock("@/state/protocol.tsx", () => ({ useProtocol: () => protocol }));
vi.mock("@/components/protocol/FundAccount.tsx", () => ({ FundAccount: () => null }));
vi.mock("@/components/protocol/EnableStarUsd.tsx", () => ({ EnableStarUsd: () => null }));
vi.mock("@/components/protocol/StabilityPoolSummary.tsx", () => ({ StabilityPoolSummary: () => null }));

const protocol = {
  config: { network: { name: "local" }, fingerprint: "local" },
  address: "owner", beginTx: () => () => {}, refresh: async () => {},
  wallet: {
    starUsd: 900n * unit, spendableXlm: 9000n * unit, trustlineEnabled: true,
    sp: { compoundedDeposit: 100n * unit, stashedCollateral: unit, canClaimStashed: false },
  },
  branch: {
    lifecycle: "active", minDebt: 500n * unit, price: scale, redemptionPrice: scale,
    mcr: 132n * scale / 100n, ccr: 150n * scale / 100n, batchBuffer: scale / 20n,
    totalDebt: 1000n * unit, debtCap: 5000n * unit, vaultCollateral: 3000n * unit,
    redeemable: true, borrowTerms: null,
  },
};
const vault: LatestTroveView = {
  id: 2, status: "Active", owner: "owner", entireCollateral: 1000n * unit, entireDebt: 510n * unit,
  annualInterestRate: scale / 20n, annualManagementFee: 0n, accruedForRate: 0n,
  accruedInterest: 0n, accruedBatchFee: 0n, redistributedDebt: 0n, redistributedCollateral: 0n,
  lastUpdate: 0n, lastRateChange: 0n, batchManager: null,
};
const ctx = {
  lifecycle: "active" as const, redeemable: true, withdrawSafe: true, spFunded: true, isFinalLiveVault: false,
};
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const confirm = () => button("Confirm in wallet");
const change = (id: string, value: string) =>
  fireEvent.change(document.getElementById(id)!, { target: { value } });
const tab = (name: string) => screen.getByRole("tab", { name });

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  protocol.wallet.sp = { compoundedDeposit: 100n * unit, stashedCollateral: unit, canClaimStashed: false };
  for (const method of [mock.adjust, mock.close, mock.provide, mock.withdraw, mock.claim, mock.redeem, mock.open]) {
    method.mockResolvedValue({ result: { id: 3 } });
  }
  mock.submit.mockResolvedValue({ hash: "receipt", result: { id: 4 } });
});

describe("transaction forms", () => {
  it("requires a new simulation after editing a borrow amount", async () => {
    const user = userEvent.setup();
    render(<VaultActionPanel vault={vault} ctx={ctx} />);
    await user.click(tab("Borrow"));
    change("adjust-amount", "10");
    await user.click(button("Simulate"));
    expect(confirm().disabled).toBe(false);
    change("adjust-amount", "20");
    expect(confirm().disabled).toBe(true);
    await user.click(confirm());
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it("discards a deposit review on a mode or claim preference change", async () => {
    const user = userEvent.setup();
    render(<StabilityPoolPage />);
    await user.click(button("Simulate"));
    expect(confirm().disabled).toBe(false);
    await user.click(tab("Withdraw"));
    expect(confirm().disabled).toBe(true);
    await user.click(button("Simulate"));
    expect(mock.withdraw).toHaveBeenCalledOnce();
    expect(confirm().disabled).toBe(false);
    await user.click(screen.getByRole("checkbox"));
    expect(confirm().disabled).toBe(true);
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it("discards the redemption quote on a fee edit", async () => {
    const user = userEvent.setup();
    render(<RedeemPage />);
    await user.click(button("Simulate"));
    expect(confirm().disabled).toBe(false);
    change("redeem-fee", "2");
    expect(confirm().disabled).toBe(true);
    expect(screen.queryByText(/Refunded/)).toBeNull();
  });

  it("uses the minimum debt as the default and never remembers a canceled vault", async () => {
    const user = userEvent.setup();
    mock.submit.mockRejectedValue(new Error("Canceled"));
    render(<OpenVaultPage />);
    expect(screen.getByDisplayValue("500")).toBeTruthy();
    await user.click(button("Simulate"));
    await user.click(confirm());
    expect(mock.submit).toHaveBeenCalledOnce();
    expect(mock.remember).not.toHaveBeenCalled();
    expect(mock.navigate).not.toHaveBeenCalled();
  });

  it("records only the ID returned after submission", async () => {
    const user = userEvent.setup();
    render(<OpenVaultPage />);
    await user.click(button("Simulate"));
    await user.click(confirm());
    await waitFor(() => expect(mock.navigate).toHaveBeenCalledWith("/vaults/xlm/4"));
    expect(mock.remember).toHaveBeenCalledWith("local", "owner", 4);
  });

  it("limits partial repayment and blocks both routes to a final live close", async () => {
    const user = userEvent.setup();
    render(<VaultActionPanel vault={vault} ctx={{ ...ctx, isFinalLiveVault: true }} />);
    await user.click(tab("Repay"));
    await user.click(screen.getByRole("button", { name: /Use maximum 10(\.00)? starUSD/ }));
    await user.click(button("Simulate"));
    expect(mock.adjust).toHaveBeenCalledWith(protocol.config, "owner", expect.objectContaining({ debtRepayment: 10n * unit }));
    change("adjust-amount", "11");
    expect(button("Simulate").disabled).toBe(true);
    change("adjust-amount", "510");
    expect(button("Simulate").disabled).toBe(true);
    await user.click(tab("Close"));
    expect(button("Simulate").disabled).toBe(true);
    expect(mock.close).not.toHaveBeenCalled();
  });

  // The app refetches every 30 seconds and debt accrues continuously.
  const accrue = (interest: bigint) => ({ ...vault, entireDebt: vault.entireDebt + interest, accruedInterest: interest });

  it("keeps a close review when a background refresh adds interest", async () => {
    const user = userEvent.setup();
    const view = render(<VaultActionPanel vault={vault} ctx={ctx} />);
    await user.click(tab("Close"));
    await user.click(button("Simulate"));
    view.rerender(<VaultActionPanel vault={accrue(243n)} ctx={ctx} />);
    expect(button("Confirm close in wallet").disabled).toBe(false);
  });

  it("keeps a full repayment review until interest exceeds the signed allowance", async () => {
    const user = userEvent.setup();
    const view = render(<VaultActionPanel vault={vault} ctx={ctx} />);
    await user.click(tab("Repay"));
    await user.click(screen.getByRole("button", { name: /Use maximum/ }));
    await user.click(button("Simulate"));
    expect(mock.close).toHaveBeenCalledWith(protocol.config, "owner", 2, vault.entireDebt + 100_000n);
    view.rerender(<VaultActionPanel vault={accrue(100_000n)} ctx={ctx} />);
    expect(button("Confirm close in wallet").disabled).toBe(false);
    view.rerender(<VaultActionPanel vault={accrue(100_001n)} ctx={ctx} />);
    expect(confirm().disabled).toBe(true);
  });

  it("finishes a close that confirms after a background refresh", async () => {
    const user = userEvent.setup();
    let land!: (receipt: unknown) => void;
    mock.submit.mockReturnValue(new Promise((resolve) => { land = resolve; }));
    const view = render(<VaultActionPanel vault={vault} ctx={ctx} />);
    await user.click(tab("Close"));
    await user.click(button("Simulate"));
    await user.click(button("Confirm close in wallet"));
    await user.click(button("Close vault in wallet"));
    view.rerender(<VaultActionPanel vault={accrue(243n)} ctx={ctx} />);
    await act(async () => { land({ hash: "receipt", result: null }); });
    expect(mock.navigate).toHaveBeenCalledWith("/vaults/xlm");
  });

  it("allows closure of the last vault after shutdown", async () => {
    const user = userEvent.setup();
    render(<VaultActionPanel vault={vault} ctx={{ ...ctx, isFinalLiveVault: true, lifecycle: "shutdown" }} />);
    await user.click(tab("Close"));
    await user.click(button("Simulate"));
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("omits manual rate changes for managed vaults", () => {
    render(<VaultActionPanel vault={{ ...vault, batchManager: "manager" }} ctx={ctx} />);
    expect(screen.queryByRole("tab", { name: "Rate" })).toBeNull();
    expect(tab("Borrow")).toBeTruthy();
  });

  it("offers standalone claims only after verifying the deposit snapshot", async () => {
    const user = userEvent.setup();
    const view = render(<StabilityPoolPage />);
    expect(screen.queryByRole("button", { name: "Claim XLM" })).toBeNull();
    protocol.wallet.sp = { compoundedDeposit: 0n, stashedCollateral: unit, canClaimStashed: true };
    view.rerender(<StabilityPoolPage />);
    await user.click(button("Claim XLM"));
    expect(mock.claim).toHaveBeenCalledOnce();
    expect(mock.submit).toHaveBeenCalledOnce();
  });
});
