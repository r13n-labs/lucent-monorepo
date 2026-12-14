export type OrderingHint = {
  previous_id?: number;
  next_id?: number;
};

export type SortedNode = {
  id: number;
  annualRate: bigint;
};

const INSERT_ID = 0xffff_ffff;

function compareRateId(rateA: bigint, idA: number, rateB: bigint, idB: number): number {
  if (rateA < rateB) {
    return -1;
  }
  if (rateA > rateB) {
    return 1;
  }
  if (idA < idB) {
    return -1;
  }
  if (idA > idB) {
    return 1;
  }
  return 0;
}

/**
 * stellar-sdk `Client.from` wraps `Result<T, E>` as `{ value: T }`.
 * Option::Some is usually a bare T; Option::None is `null`.
 */
export function unwrapHostValue(raw: unknown): unknown {
  let current = raw;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || current === undefined || typeof current !== "object") {
      return current;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === "value") {
      current = record.value;
      continue;
    }
    if (keys.length === 1 && keys[0] === "Ok") {
      current = record.Ok;
      continue;
    }
    if (record.tag === "Ok" && Array.isArray(record.values)) {
      current = record.values[0];
      continue;
    }
    return current;
  }
  return current;
}

export function parseTroveId(raw: unknown): number | null {
  const value = unwrapHostValue(raw);
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "bigint" && value > 0n) {
    return Number(value);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const nested =
      record.trove && typeof record.trove === "object"
        ? (record.trove as Record<string, unknown>).id
        : undefined;
    const id = Number(record.id ?? nested);
    if (Number.isInteger(id) && id > 0) {
      return id;
    }
  }
  return null;
}

export function parseOptionalU32(raw: unknown): number | null {
  const value = unwrapHostValue(raw);
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string" && value !== "") {
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : null;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("None" in record || record.tag === "None") {
      return null;
    }
    if ("Some" in record) {
      return parseOptionalU32(record.Some);
    }
    if (record.tag === "Some" && Array.isArray(record.values)) {
      return parseOptionalU32(record.values[0]);
    }
  }
  return null;
}

export type OrderingHintOptions = {
  /** Drop this id before picking neighbors (reinsert removes the node first). */
  excludeId?: number;
  /** Known id for equal-rate ordering. Open-vault uses a max id. */
  insertId?: number;
};

/**
 * Insertion neighbors for SortedTroves, which is ordered by (annual_rate, id).
 * `previous` must be adjacent and <= the new key; `next` adjacent and >=.
 * Using a max id treats the new vault as last among equal rates.
 */
export function orderingHintForRate(
  nodesHeadToTail: SortedNode[],
  annualRate: bigint,
  options: OrderingHintOptions = {},
): OrderingHint {
  const insertId = options.insertId ?? INSERT_ID;
  const nodes =
    options.excludeId === undefined
      ? nodesHeadToTail
      : nodesHeadToTail.filter((node) => node.id !== options.excludeId);
  if (nodes.length === 0) {
    return {};
  }
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (compareRateId(node.annualRate, node.id, annualRate, insertId) >= 0) {
      return {
        previous_id: index === 0 ? undefined : nodes[index - 1].id,
        next_id: node.id,
      };
    }
  }
  return {
    previous_id: nodes[nodes.length - 1].id,
    next_id: undefined,
  };
}
