import { describe, expect, it } from "vitest";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";

import {
  asAddress,
  asBigInt,
  asNumber,
  asRecord,
  decodeEvent,
  enumTag,
  eventKey,
} from "../decode/scval";

const CONTRACT = "CCBV7NVIRCWUY7I4RGNHG7N3PW7FQFVJUG3MT2RW2TMVPXBTQCQ5MT54";
const OWNER = "GA4RHHEWWFU2KMON4GRN4TQI5G26CSXQQT5WPVSIKUDBSW7X7MF5AIZT";

function sym(value: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(value);
}

/**
 * Build the ScVal shape soroban-sdk 25 emits for a #[contractevent]:
 * topics = [Symbol(contract), Symbol(event), ...#[topic] fields]
 * data   = ScMap { field -> value }   (DataFormat::Map is the macro default)
 */
function makeEvent(topics: xdr.ScVal[], data: xdr.ScVal) {
  return {
    contractId: CONTRACT,
    topic: topics,
    value: data,
    ledger: { sequence: 4519435, closed_at: "2026-09-05T15:06:00Z" },
    ledgerClosedAt: "2026-09-05T15:06:00Z",
    txHash: "abc123",
    id: "0004519435-0000000001",
  } as never;
}

/** A Trove struct as the contract serialises it (snake_case ScMap). */
function troveScVal(overrides: Record<string, unknown> = {}): xdr.ScVal {
  return nativeToScVal(
    {
      id: 7,
      collateral: 50_000_000_000n,
      debt: 1_000_958_904n,
      stake: 50_000_000_000n,
      status: xdr.ScVal.scvVec([sym("Active")]),
      created_at: 1_753_625_114n,
      updated_at: 1_753_625_114n,
      last_debt_update_at: 1_753_625_114n,
      last_rate_change_at: 1_753_625_114n,
      annual_interest_rate: 5_000_000_000_000n,
      batch_manager: xdr.ScVal.scvVoid(),
      batch_debt_shares: 0n,
      reward_snapshot_collateral: 0n,
      reward_snapshot_debt: 0n,
      ...overrides,
    },
    {
      type: {
        id: ["symbol", "u32"],
        collateral: ["symbol", "i128"],
        debt: ["symbol", "i128"],
        stake: ["symbol", "i128"],
        created_at: ["symbol", "u64"],
        updated_at: ["symbol", "u64"],
        last_debt_update_at: ["symbol", "u64"],
        last_rate_change_at: ["symbol", "u64"],
        annual_interest_rate: ["symbol", "i128"],
        batch_debt_shares: ["symbol", "i128"],
        reward_snapshot_collateral: ["symbol", "i128"],
        reward_snapshot_debt: ["symbol", "i128"],
      },
    },
  );
}

describe("decodeEvent", () => {
  it("decodes a trove/updated event into topics and a data map", () => {
    const event = makeEvent(
      [sym("trove"), sym("updated"), nativeToScVal(7, { type: "u32" })],
      nativeToScVal({ trove: troveScVal() }, { type: { trove: ["symbol", undefined] } }),
    );

    const decoded = decodeEvent(event);
    expect(decoded).not.toBeNull();
    expect(eventKey(decoded!)).toBe("trove/updated");
    expect(decoded!.contractId).toBe(CONTRACT);
    expect(decoded!.ledger).toBe(4519435);
    expect(decoded!.txHash).toBe("abc123");

    // trove_id is the third topic.
    expect(asNumber(decoded!.topics[2], 0)).toBe(7);

    const trove = asRecord(decoded!.data.trove);
    // Amounts stay integer base units (1e7) and rates stay 1e14 — never floats.
    expect(asBigInt(trove.collateral)).toBe(50_000_000_000n);
    expect(asBigInt(trove.debt)).toBe(1_000_958_904n);
    expect(asBigInt(trove.annual_interest_rate)).toBe(5_000_000_000_000n);
    expect(typeof asBigInt(trove.debt)).toBe("bigint");
  });

  it("reads a unit-variant enum regardless of decoded shape", () => {
    const event = makeEvent(
      [sym("trove"), sym("updated"), nativeToScVal(7, { type: "u32" })],
      nativeToScVal({ trove: troveScVal() }, { type: { trove: ["symbol", undefined] } }),
    );
    const trove = asRecord(decodeEvent(event)!.data.trove);
    expect(enumTag(trove.status, "NonExistent")).toBe("Active");

    // The same helper tolerates the other two shapes seen in the wild.
    expect(enumTag(["Zombie"], "NonExistent")).toBe("Zombie");
    expect(enumTag({ tag: "ClosedByOwner" }, "NonExistent")).toBe("ClosedByOwner");
    expect(enumTag(undefined, "NonExistent")).toBe("NonExistent");
  });

  it("treats Option::None as null and Option::Some as its value", () => {
    const none = makeEvent(
      [sym("trove"), sym("updated"), nativeToScVal(7, { type: "u32" })],
      nativeToScVal({ trove: troveScVal() }, { type: { trove: ["symbol", undefined] } }),
    );
    expect(asAddress(asRecord(decodeEvent(none)!.data.trove).batch_manager)).toBeNull();

    const some = makeEvent(
      [sym("trove"), sym("updated"), nativeToScVal(7, { type: "u32" })],
      nativeToScVal(
        { trove: troveScVal({ batch_manager: nativeToScVal(OWNER, { type: "address" }) }) },
        { type: { trove: ["symbol", undefined] } },
      ),
    );
    expect(asAddress(asRecord(decodeEvent(some)!.data.trove).batch_manager)).toBe(OWNER);
  });

  it("decodes a stability_pool/deposit event with an address topic", () => {
    const event = makeEvent(
      [sym("stability_pool"), sym("deposit"), nativeToScVal(OWNER, { type: "address" })],
      nativeToScVal(
        { deposit: 500_000_000n, collateral_paid: 1_234n, yield_paid: 42n },
        {
          type: {
            deposit: ["symbol", "i128"],
            collateral_paid: ["symbol", "i128"],
            yield_paid: ["symbol", "i128"],
          },
        },
      ),
    );
    const decoded = decodeEvent(event)!;
    expect(eventKey(decoded)).toBe("stability_pool/deposit");
    expect(asAddress(decoded.topics[2])).toBe(OWNER);
    expect(asBigInt(decoded.data.deposit)).toBe(500_000_000n);
    expect(asBigInt(decoded.data.yield_paid)).toBe(42n);
  });

  it("decodes standard NFT events, which carry a single derived topic", () => {
    // #[contractevent] without explicit topics derives one snake_case topic.
    const event = makeEvent(
      [
        sym("transfer"),
        nativeToScVal(OWNER, { type: "address" }),
        nativeToScVal(OWNER, { type: "address" }),
      ],
      nativeToScVal({ token_id: 7 }, { type: { token_id: ["symbol", "u32"] } }),
    );
    const decoded = decodeEvent(event)!;
    expect(String(decoded.topics[0])).toBe("transfer");
    expect(asNumber(decoded.data.token_id, 0)).toBe(7);
  });

  it("returns null rather than throwing on an undecodable event", () => {
    expect(decodeEvent({ topic: [], value: undefined } as never)).toBeNull();
  });

  it("exposes a standard SAC mint's bare i128 amount via `value`, not just `data`", () => {
    // A Stellar Asset Contract's mint/burn/clawback carry a bare scalar, not a
    // #[contractevent] map, so `data` is `{}` and only `value` has the amount.
    const event = makeEvent(
      [sym("mint"), nativeToScVal(OWNER, { type: "address" })],
      nativeToScVal(1_000_958_904n, { type: "i128" }),
    );
    const decoded = decodeEvent(event)!;
    expect(decoded.data).toEqual({});
    expect(asBigInt(decoded.value)).toBe(1_000_958_904n);
    // The bug this guards against: decoding the raw, un-decoded XDR ScVal
    // (rather than the native value) always falls through asBigInt's
    // fallback, silently reporting every mint/burn as zero.
    expect(asBigInt((event as { value: unknown }).value)).toBe(0n);
  });
});
