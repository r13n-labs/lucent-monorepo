import { describe, expect, it } from "vitest";

import {
  orderingHintForRate,
  parseOptionalU32,
  parseTroveId,
  unwrapHostValue,
} from "./ordering-hint.ts";

const RATE_1 = 1_000_000_000_000n;
const RATE_5 = 5_000_000_000_000n;
const RATE_8 = 8_000_000_000_000n;
const RATE_10 = 10_000_000_000_000n;

describe("orderingHintForRate", () => {
  it("returns an empty hint for an empty list", () => {
    expect(orderingHintForRate([], RATE_5)).toEqual({});
  });

  it("inserts below the head when the new rate is lowest", () => {
    expect(
      orderingHintForRate(
        [
          { id: 3, annualRate: RATE_5 },
          { id: 4, annualRate: RATE_10 },
        ],
        RATE_1,
      ),
    ).toEqual({ previous_id: undefined, next_id: 3 });
  });

  it("inserts between adjacent neighbors when the rate sits in the middle", () => {
    expect(
      orderingHintForRate(
        [
          { id: 1, annualRate: RATE_1 },
          { id: 2, annualRate: RATE_8 },
        ],
        RATE_5,
      ),
    ).toEqual({ previous_id: 1, next_id: 2 });
  });

  it("excludes the reinserted vault so neighbors are adjacent after remove", () => {
    expect(
      orderingHintForRate(
        [
          { id: 1, annualRate: RATE_5 },
          { id: 9, annualRate: RATE_5 },
          { id: 3, annualRate: RATE_8 },
        ],
        RATE_5,
        { excludeId: 9, insertId: 9 },
      ),
    ).toEqual({ previous_id: 1, next_id: 3 });
  });

  it("uses the tail as previous when the new rate is the highest", () => {
    expect(
      orderingHintForRate(
        [
          { id: 1, annualRate: RATE_5 },
          { id: 7, annualRate: RATE_8 },
        ],
        RATE_10,
      ),
    ).toEqual({ previous_id: 7, next_id: undefined });
  });
});

describe("parseOptionalU32", () => {
  it("reads Soroban Option encodings", () => {
    expect(parseOptionalU32(null)).toBeNull();
    expect(parseOptionalU32(4)).toBe(4);
    expect(parseOptionalU32({ Some: 8 })).toBe(8);
    expect(parseOptionalU32({ None: null })).toBeNull();
  });

  it("unwraps stellar-sdk Result { value } wrappers used by head/tail", () => {
    expect(parseOptionalU32({ value: 1 })).toBe(1);
    expect(parseOptionalU32({ value: 18 })).toBe(18);
    expect(parseOptionalU32({ value: null })).toBeNull();
    expect(parseOptionalU32({ Ok: 3 })).toBe(3);
  });
});

describe("parseTroveId", () => {
  it("reads a Trove id from stellar-sdk Result envelopes", () => {
    expect(parseTroveId({ value: { id: 19, annual_interest_rate: 5n } })).toBe(19);
    expect(parseTroveId({ id: 7 })).toBe(7);
    expect(parseTroveId({ value: { trove: { id: 3 } } })).toBe(3);
    expect(parseTroveId({})).toBeNull();
  });
});

describe("unwrapHostValue", () => {
  it("unwraps a one-key Result envelope without touching inner structs", () => {
    const inner = { trove: { annual_interest_rate: 5n }, entire_debt: 1n };
    expect(unwrapHostValue({ value: inner })).toEqual(inner);
    expect(unwrapHostValue(inner)).toEqual(inner);
  });
});
