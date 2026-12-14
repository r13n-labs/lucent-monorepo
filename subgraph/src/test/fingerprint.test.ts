import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { addressBookFingerprint } from "../config/fingerprint";

const identity = { network: "mainnet", startBlock: 10, contracts: { trove_manager: "C1" }, riskParameters: { mcr: "1" } };
const { riskParameters, ...head } = identity;
const withGuard = (version: number) => ({ ...head, storageVersions: { trove_manager: version }, riskParameters });

describe("addressBookFingerprint", () => {
  it("matches address books written before storage versions existed", () => {
    const before = createHash("sha256").update(JSON.stringify(identity, null, 2)).digest("hex");
    expect(addressBookFingerprint(identity)).toBe(before);
    expect(addressBookFingerprint(withGuard(1))).toBe(before);
    expect(addressBookFingerprint(withGuard(3))).toBe(before);
  });
  it("changes when the indexed dataset changes", () => {
    expect(addressBookFingerprint({ ...identity, startBlock: 11 })).not.toBe(addressBookFingerprint(identity));
    expect(addressBookFingerprint({ ...identity, contracts: { trove_manager: "C2" } })).not.toBe(addressBookFingerprint(identity));
  });
});
