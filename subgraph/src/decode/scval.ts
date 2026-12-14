/**
 * ScVal decoding for Lucent contract events.
 *
 * soroban-sdk 25 `#[contractevent]` defaults to `DataFormat::Map` (verified in
 * soroban-sdk-macros-25.3.1/src/derive_event.rs — `DataFormat` derives Default
 * with `#[default] Map`). So for every Lucent event:
 *
 *   topics = [Symbol(contract), Symbol(event), ...#[topic] fields]
 *   data   = ScMap { field_name -> value }   for the remaining fields
 *
 * Nested `#[contracttype]` structs are themselves ScMaps, and unit-variant
 * enums (TroveStatus) are ScVec[Symbol]. `scValToNative` handles the primitive
 * conversions; the helpers here normalise the shapes the generated code
 * produces so mappings can read plain, well-typed values.
 */
// stellar-base directly, not the @stellar/stellar-sdk barrel: importing any
// symbol from the sdk root evaluates its whole CJS module body, which pulls in
// axios (for the Horizon/RPC HTTP client) even though decoding never makes a
// network call. Inside the indexer's sandboxed worker, axios's lazy
// https-proxy-agent init throws ("'deleteProperty' on proxy... property
// 'DEBUG'") the first time ANY mapping runs — reproduced against a live local
// chain, where it crash-looped on the very first event of the whole run.
import { scValToNative, xdr } from "@stellar/stellar-base";
import type { SorobanEvent } from "@subql/types-stellar";

/** A decoded Soroban event: identity plus native topics and data. */
export type DecodedEvent = {
  contractId: string;
  /** Topic symbols, e.g. ["trove", "updated", 7]. Index 0/1 identify the event. */
  topics: unknown[];
  /** `#[contractevent]` data map: field name -> native value. `{}` when the
   * decoded value is not a map (see `value` for that case). */
  data: Record<string, unknown>;
  /**
   * The decoded `event.value` regardless of shape. Lucent's own
   * `#[contractevent]`s always decode to a map (`data` covers those), but
   * standard SAC events (mint/burn/clawback) carry a bare scalar amount here
   * instead — `data` would be `{}` for those.
   */
  value: unknown;
  ledger: number;
  timestamp: Date;
  txHash: string;
  /** Stable per-event id; SubQuery gives one per emitted event. */
  eventId: string;
};

function contractIdOf(event: SorobanEvent): string {
  const raw = (event as { contractId?: unknown }).contractId;
  if (typeof raw === "string") return raw;
  // stellar-sdk returns a Contract instance on newer versions.
  if (raw && typeof (raw as { contractId?: () => string }).contractId === "function") {
    return (raw as { contractId: () => string }).contractId();
  }
  if (raw && typeof (raw as { toString?: () => string }).toString === "function") {
    return String(raw);
  }
  return "";
}

function ledgerOf(event: SorobanEvent): number {
  const ledger = (event as { ledger?: unknown }).ledger;
  if (typeof ledger === "number") return ledger;
  const seq = (ledger as { sequence?: number } | null)?.sequence;
  return typeof seq === "number" ? seq : 0;
}

function timestampOf(event: SorobanEvent): Date {
  const closedAt = (event as { ledgerClosedAt?: string }).ledgerClosedAt;
  if (closedAt) {
    const parsed = new Date(closedAt);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const blockClose = (event.ledger as { closed_at?: string } | null)?.closed_at;
  if (blockClose) {
    const parsed = new Date(blockClose);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(0);
}

function safeNative(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  try {
    return scValToNative(value as xdr.ScVal);
  } catch {
    return null;
  }
}

/**
 * Normalise the event into native JS. Returns null when the payload cannot be
 * decoded, so a malformed or unexpected event is skipped rather than fatal.
 */
export function decodeEvent(event: SorobanEvent): DecodedEvent | null {
  const rawTopics = (event as { topic?: unknown[] }).topic ?? [];
  const topics = rawTopics.map((t) => safeNative(t));

  const decodedValue = safeNative((event as { value?: unknown }).value);
  const data =
    decodedValue !== null && typeof decodedValue === "object" && !Array.isArray(decodedValue)
      ? (decodedValue as Record<string, unknown>)
      : {};

  const contractId = contractIdOf(event);
  if (!contractId) return null;

  return {
    contractId,
    topics,
    data,
    value: decodedValue,
    ledger: ledgerOf(event),
    timestamp: timestampOf(event),
    txHash: (event as { txHash?: string }).txHash ?? "",
    eventId: (event as { id?: string }).id ?? "",
  };
}

/** The two leading symbols that identify a Lucent event, e.g. "trove/updated". */
export function eventKey(decoded: DecodedEvent): string {
  return `${String(decoded.topics[0] ?? "")}/${String(decoded.topics[1] ?? "")}`;
}

// --- value coercion -------------------------------------------------------
// Contract amounts are i128 and MUST stay integers (AGENTS.md: never use
// floating point). scValToNative already yields BigInt for i128/u64.

export function asBigInt(value: unknown, fallback = 0n): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Addresses decode to their strkey string. `Option::None` arrives as void and
 * becomes null.
 */
export function asAddress(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.value === "string") return record.value;
  }
  return null;
}

/**
 * Unit-variant enums (TroveStatus) serialise as ScVec[Symbol]. Depending on
 * the decode path they surface as ["Active"], { tag: "Active" } or "Active".
 */
export function enumTag(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === "string") {
    return value[0];
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.tag === "string") return record.tag;
  }
  return fallback;
}

/** Read a nested `#[contracttype]` struct from a decoded data map. */
export function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}
