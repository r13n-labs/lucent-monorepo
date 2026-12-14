// Amounts remain decimal integer strings at persistence and output boundaries.
export function bigintJson(value: unknown, space?: number): string {
  return JSON.stringify(
    value,
    (_key, nested) => (typeof nested === "bigint" ? nested.toString() : nested),
    space,
  );
}

export function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested) => {
    if (typeof nested === "bigint") return nested.toString();
    if (Buffer.isBuffer(nested)) return "[buffer]";
    return nested;
  });
}

export function prettyJson(value: unknown): string {
  return bigintJson(value, 2);
}
