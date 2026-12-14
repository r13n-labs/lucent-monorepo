import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

/**
 * The unmodified JSON-RPC response body that a mainnet Soroban RPC returned for
 * `getLedgers({ startLedger: 65648011, pagination: { limit: 1 } })` on 2026-11-24, when mainnet ran
 * protocol 30. It was fetched with a plain POST and stored gzip-compressed byte for byte (only the
 * response body: no request URL, headers or API key).
 *
 * The ledger header carries `StellarValueType` 3 (`stellarValueSignedMs`), which SDKs older than
 * 16.4.0 and 17.3.0 cannot decode: 14.6.1 fails with
 * `XDR Read Error: unknown StellarValueType member for value 3`.
 */
export const PROTOCOL_30_GET_LEDGERS_FIXTURE = {
  startLedger: 65_648_011,
  hash: "d7d043c19423209d75925c816388afc6c0776b656d3013159a997489dfd3dbae",
  ledgerVersion: 30,
  stellarValueTypeValue: 3,
} as const;

export type RawGetLedgersBody = {
  jsonrpc: string;
  id: number;
  result: {
    ledgers: Array<{
      hash: string;
      sequence: number;
      ledgerCloseTime: string;
      headerXdr: string;
      metadataXdr: string;
    }>;
    latestLedger: number;
    latestLedgerCloseTime: number;
    oldestLedger: number;
    oldestLedgerCloseTime: number;
    cursor: string;
  };
};

export function readProtocol30GetLedgersText(): string {
  const path = new URL(
    "./fixtures/stellar-protocol-30-getLedgers-65648011.json.gz",
    import.meta.url,
  );
  return gunzipSync(readFileSync(path)).toString("utf8");
}

export function readProtocol30GetLedgersBody(): RawGetLedgersBody {
  return JSON.parse(readProtocol30GetLedgersText());
}

/**
 * The unmodified JSON-RPC response body that a mainnet Soroban RPC returned for `getLatestLedger`
 * on 2026-11-24 (protocol 30, ledger 65650059), stored gzip-compressed byte for byte. It is the
 * response body only: no request URL, headers or API key. `metadataXdr` alone is about 1.9 MB of
 * base64, which is what every `getLatestLedger` call transfers and, in SDK 16, decodes.
 */
export const PROTOCOL_30_GET_LATEST_LEDGER_FIXTURE = {
  sequence: 65_650_059,
  closeTime: "1795536348",
  ledgerVersion: 30,
} as const;

export type RawGetLatestLedgerBody = {
  jsonrpc: string;
  id: number;
  result: {
    id: string;
    protocolVersion: number;
    sequence: number;
    closeTime: string;
    headerXdr: string;
    metadataXdr: string;
  };
};

export function readProtocol30GetLatestLedgerText(): string {
  const path = new URL(
    "./fixtures/stellar-protocol-30-getLatestLedger-65650059.json.gz",
    import.meta.url,
  );
  return gunzipSync(readFileSync(path)).toString("utf8");
}

export function readProtocol30GetLatestLedgerBody(): RawGetLatestLedgerBody {
  return JSON.parse(readProtocol30GetLatestLedgerText());
}
