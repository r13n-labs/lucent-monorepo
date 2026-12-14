/**
 * INV-01: short mixed sequence with snapshot equality on rejected actions.
 *
 * A full seeded long sequence is native-covered in borrower-operations
 * invariants; this journey proves the deployed snapshot helper on Wasm.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { UNIT } from "../../constants.js";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import {
  assertSnapshotUnchanged,
  snapshotCallerAndPools,
} from "../../harness/snapshot.js";
import { MissingAuthorizationError } from "../../harness/invoke.js";
import { SdkMutations } from "../../harness/sdk-mutations.js";

describe("INV-01 rejected actions preserve snapshot", () => {
  let fx: Fixture;
  let sdk: SdkMutations;

  beforeAll(async () => {
    fx = await getFixture();
    sdk = new SdkMutations(fx.network, fx.deployment);
  }, 120_000);

  it("omitted-auth provide does not change caller or pool balances", async () => {
    const before = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    await expect(
      sdk.provideToSp(fx.borrowerA, UNIT, false, {
        omitAuthAddresses: [fx.borrowerA.publicKey()],
      }),
    ).rejects.toBeInstanceOf(MissingAuthorizationError);
    const after = await snapshotCallerAndPools({
      network: fx.network,
      deployment: fx.deployment,
      clients: fx.clients,
      viewer: fx.admin,
      caller: fx.borrowerA.publicKey(),
    });
    assertSnapshotUnchanged(before, after, "INV-01 omitted-auth provide");
  });
});
