import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";

/** An event topic that is a muxed contract address: `muxed-contract:<C... contract>:<u64 id>`. */
export const MUXED_CONTRACT_TOPIC_PREFIX = "muxed-contract:";
/** An event topic the SDK cannot convert: `undecodable-scval:<ScVal type>:<base64 ScVal XDR>`. */
export const UNDECODABLE_TOPIC_PREFIX = "undecodable-scval:";

/** True for the text `eventTopicText` produces when it cannot give a plain native value. */
export function isUnrepresentedTopic(text: string): boolean {
  return text.startsWith(MUXED_CONTRACT_TOPIC_PREFIX) || text.startsWith(UNDECODABLE_TOPIC_PREFIX);
}

function nativeTopicText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString("hex");
  }
  if (value && typeof value === "object" && "toString" in value) return String(value);
  return "unknown";
}

function muxedContractText(value: xdr.ScVal): string | null {
  if (value.switch().value !== xdr.ScValType.scvAddress().value) return null;
  const address = value.address();
  if (address.switch().value !== xdr.ScAddressType.scAddressTypeMuxedContract().value) return null;
  const muxed = address.muxedContract();
  const contract = Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(muxed.contractId()));
  return `${MUXED_CONTRACT_TOPIC_PREFIX}${contract.toString()}:${muxed.id().toString()}`;
}

/**
 * Text for one event topic. It never throws, so one topic the SDK cannot convert cannot fail a whole
 * event page. `scValToNative` rejects muxed contract addresses, which the SDK has no StrKey for, so
 * those get an explicit text form; any other unconvertible value keeps its exact XDR. Callers that
 * need a real address must reject results for which `isUnrepresentedTopic` is true.
 */
export function eventTopicText(value: xdr.ScVal): string {
  const muxed = muxedContractText(value);
  if (muxed !== null) return muxed;
  try {
    return nativeTopicText(scValToNative(value));
  } catch {
    return `${UNDECODABLE_TOPIC_PREFIX}${value.switch().name}:${value.toXDR("base64")}`;
  }
}
