/**
 * RUN-02: time-suite setup fails if ledger time cannot advance.
 *
 * Scenario: RUN-02
 * Invariant: cooldown and interest tests use ledger timestamps, never
 * wall-clock sleeps, and never skip economic assertions.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { getFixture, type Fixture } from "../../harness/fixture.js";
import { advanceLedgerTime } from "../../harness/time.js";

describe("deterministic ledger time", () => {
  let fx: Fixture;
  let beforeInterest: bigint;

  beforeAll(async () => {
    fx = await getFixture();
    beforeInterest = await fx.clients.pendingInterest(fx.admin);
    await advanceLedgerTime(7 * 24 * 60 * 60);
  }, 180_000);

  it("pending interest is positive after a proven ledger advance", async () => {
    const pending = await fx.clients.pendingInterest(fx.admin);
    expect(pending).toBeGreaterThan(beforeInterest);
    expect(pending).toBeGreaterThan(0n);
  });
});
