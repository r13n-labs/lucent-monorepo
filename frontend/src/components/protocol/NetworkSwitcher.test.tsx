// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NetworkSwitcher } from "./NetworkSwitcher.tsx";

const protocol = { networkId: "mainnet", profile: { label: "Mainnet" }, switchNetwork: vi.fn(), txBusy: false };
vi.mock("@/state/protocol.tsx", () => ({ useProtocol: () => protocol }));

afterEach(cleanup);
beforeEach(() => { protocol.switchNetwork.mockClear(); protocol.txBusy = false; });

describe("NetworkSwitcher", () => {
  it("switches immediately, without a confirmation", async () => {
    render(<NetworkSwitcher />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /network: mainnet/i }));
    await user.click(await screen.findByRole("menuitem", { name: /Testnet/ }));
    expect(protocol.switchNetwork).toHaveBeenCalledWith("testnet");
  });
  it("is locked while a transaction is in flight", () => {
    protocol.txBusy = true;
    render(<NetworkSwitcher />);
    expect(screen.getByRole("button", { name: /network: mainnet/i }).hasAttribute("disabled")).toBe(true);
  });
});
