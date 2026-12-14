/** Convert a non-negative bigint to a decimal string for Soroban i128 CLI/SDK args. */
export function i128String(value: bigint): string {
  if (value < 0n) {
    throw new Error(`expected non-negative i128, got ${value}`);
  }
  return value.toString(10);
}

export function parseI128(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`unsafe number for i128: ${value}`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    return BigInt(value);
  }
  throw new Error(`cannot parse i128 from ${typeof value}: ${String(value)}`);
}

export function expectApprox(
  actual: bigint,
  expected: bigint,
  tolerance: bigint,
  label: string,
): void {
  const delta = actual >= expected ? actual - expected : expected - actual;
  if (delta > tolerance) {
    throw new Error(
      `${label}: expected ~${expected} (±${tolerance}), got ${actual}`,
    );
  }
}
