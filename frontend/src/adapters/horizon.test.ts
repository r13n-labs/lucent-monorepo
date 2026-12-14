import { describe, expect, it } from "vitest";

import { parseToken } from "@/domain/format.ts";

import { FRIENDBOT_ALREADY_FUNDED, friendbotErrorMessage, friendbotUrlFor } from "./faucet.ts";
import {
  isHorizonNotFound,
  nativeXlmFromHorizonBalances,
  starUsdFromHorizonBalances,
} from "./horizon.ts";
import { emptyUnfundedWallet, recoverWalletFromHorizonError } from "./unfunded-wallet.ts";

describe("Horizon 404 and Friendbot", () => {
  it("treats Horizon NotFound as an unfunded empty wallet instead of a failed query", () => {
    const error = { name: "NotFoundError", response: { status: 404 } };
    expect(isHorizonNotFound(error)).toBe(true);
    const snapshot = recoverWalletFromHorizonError(error, "GUNFUNDED", [12]);
    expect(snapshot).toEqual(emptyUnfundedWallet("GUNFUNDED", [12]));
    expect(snapshot.accountExists).toBe(false);
    expect(snapshot.totalXlm).toBe(0n);
    expect(snapshot.starUsd).toBe(0n);
    expect(() =>
      recoverWalletFromHorizonError(new Error("RPC exploded"), "GUNFUNDED", []),
    ).toThrow("RPC exploded");
  });

  it("reads native XLM from Horizon balances as integer base units", () => {
    const amount = nativeXlmFromHorizonBalances([
      { asset_type: "credit_alphanum12", balance: "1.0000000" },
      { asset_type: "native", balance: "10000.0000000" },
    ]);
    expect(amount).toBe(parseToken("10000.0000000"));
  });

  it("reads starUSD from Horizon balances as integer base units", () => {
    const amount = starUsdFromHorizonBalances([
      { asset_type: "native", balance: "8498.3510546" },
      { asset_type: "credit_alphanum12", asset_code: "starUSD", balance: "100.0000000" },
    ]);
    expect(amount).toBe(parseToken("100.0000000"));
  });

  it("builds a Friendbot fund URL for any base", () => {
    const url = friendbotUrlFor("http://localhost:8000/friendbot", "GUNFUNDEDACCOUNT");
    expect(url.includes("friendbot")).toBe(true);
    expect(url.includes("addr=GUNFUNDEDACCOUNT")).toBe(true);
  });

  it("explains that Friendbot cannot top up an account it already created", () => {
    const body = JSON.stringify({
      type: "https://stellar.org/friendbot-errors/bad_request",
      title: "Bad Request",
      status: 400,
      detail: "account already funded to starting balance",
    });
    expect(friendbotErrorMessage(400, body)).toBe(FRIENDBOT_ALREADY_FUNDED);
  });

  it("surfaces the Friendbot problem detail instead of a bare status code", () => {
    const body = JSON.stringify({ status: 500, detail: "friendbot is out of funds" });
    expect(friendbotErrorMessage(500, body)).toBe(
      "Friendbot funding failed (500): friendbot is out of funds",
    );
    expect(friendbotErrorMessage(502, "<html>bad gateway</html>")).toBe(
      "Friendbot funding failed (502): <html>bad gateway</html>",
    );
    expect(friendbotErrorMessage(503, "")).toBe("Friendbot funding failed (503)");
  });
});
