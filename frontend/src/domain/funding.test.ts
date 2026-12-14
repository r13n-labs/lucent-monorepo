import { describe, expect, it } from "vitest";
import mainnet from "@/config/generated/mainnet-deployment.json";
import testnet from "@/config/generated/testnet-deployment.json";
import type { SanitizedDeployment } from "@/config/types.ts";
import { fundingGuidance } from "./funding.ts";

const ADDRESS = "GAG4X7IZ5BVHVPCH4ZEFVDGVQ2IL4N4S3XXQDKELDZZMQLXLSASGYQGI";
const asConfig = (value: unknown) => value as SanitizedDeployment;

describe("fundingGuidance", () => {
  it("tells mainnet users to send XLM", () => {
    expect(fundingGuidance(asConfig(mainnet), ADDRESS)).toEqual({ kind: "send_xlm" });
  });
  it("links testnet users to the public Friendbot with their address", () => {
    expect(fundingGuidance(asConfig(testnet), ADDRESS)).toEqual({
      kind: "faucet_link", url: `https://friendbot.stellar.org/?addr=${ADDRESS}`,
    });
  });
  it("funds in-app only on the local network", () => {
    const local = asConfig({ ...testnet, flags: { ...testnet.flags, local_network: true } });
    expect(fundingGuidance(local, ADDRESS)).toEqual({ kind: "friendbot_button" });
  });
});
