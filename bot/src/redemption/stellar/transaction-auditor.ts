import {
  Address,
  FeeBumpTransaction,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { createRpcServer } from "../../shared/stellar/rpc-server.js";
import { getTransactionAcrossRpc } from "../../shared/stellar/transaction-resolution.js";
import type { TransactionAuditEvidence, TransactionAuditor } from "../ports/transaction-auditor.js";

export type StellarTransactionAuditorOptions = {
  rpcUrl?: string;
  rpcHeaders: Record<string, string>;
  networkPassphrase: string;
  rpcPool?: RpcPool;
  resolutionRpcQuorum?: number;
  rpcTimeoutMs?: number;
};

export function extractTokenTransfers(
  events: readonly (readonly xdr.ContractEvent[])[],
): TransactionAuditEvidence["tokenTransfers"] {
  const tokenTransfers: TransactionAuditEvidence["tokenTransfers"] = [];
  for (const event of events.flat()) {
    const contractId = event.contractId();
    if (!contractId || event.type().name !== "contract") continue;
    const body = event.body().v0();
    let topics: unknown[];
    let amount: unknown;
    try {
      topics = body.topics().map((topic) => scValToNative(topic) as unknown);
      amount = scValToNative(body.data()) as unknown;
    } catch {
      // An event the SDK cannot convert (for example a muxed contract address topic emitted by any
      // contract in this transaction) is not a token transfer with string endpoints, which is
      // exactly what the filter below skips. It must not fail the whole audit.
      continue;
    }
    if (
      (topics.length !== 3 && topics.length !== 4) ||
      topics[0] !== "transfer" ||
      typeof topics[1] !== "string" ||
      typeof topics[2] !== "string" ||
      (topics.length === 4 && typeof topics[3] !== "string") ||
      typeof amount !== "bigint" ||
      amount <= 0n
    ) {
      continue;
    }
    tokenTransfers.push({
      tokenContract: Address.fromScAddress(
        xdr.ScAddress.scAddressTypeContract(contractId),
      ).toString(),
      from: topics[1],
      to: topics[2],
      amount,
    });
  }
  return tokenTransfers;
}

export class StellarTransactionAuditor implements TransactionAuditor {
  readonly #server: rpc.Server | null;

  constructor(private readonly options: StellarTransactionAuditorOptions) {
    if (!options.rpcUrl && !options.rpcPool) {
      throw new Error("transaction auditor requires an RPC URL or RPC pool");
    }
    this.#server = options.rpcUrl
      ? createRpcServer({
          url: options.rpcUrl,
          allowHttp: new URL(options.rpcUrl).protocol === "http:",
          headers: options.rpcHeaders,
          timeoutMs: options.rpcTimeoutMs ?? 10_000,
        })
      : null;
  }

  async audit(transactionHash: string): Promise<TransactionAuditEvidence> {
    if (!/^[a-f0-9]{64}$/.test(transactionHash)) {
      throw new Error("transaction audit requires a lowercase 32-byte hex hash");
    }
    const response = this.options.rpcPool
      ? await getTransactionAcrossRpc(
          this.options.rpcPool,
          transactionHash,
          this.options.resolutionRpcQuorum ?? 1,
        )
      : await this.#server?.getTransaction(transactionHash);
    if (!response) throw new Error("transaction auditor RPC is unavailable");
    if (response.txHash !== transactionHash) {
      throw new Error("transaction audit RPC returned a different hash");
    }
    const common = {
      transactionHash,
      latestLedger: BigInt(response.latestLedger),
      latestLedgerCloseTime: BigInt(response.latestLedgerCloseTime),
    };
    if (response.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      return {
        ...common,
        status: "NOT_FOUND",
        sourceAccount: null,
        sourceSequence: null,
        feeSource: null,
        feeBump: false,
        ledger: null,
        createdAt: null,
        actualFeeStroops: null,
        tokenTransfers: [],
      };
    }
    const decoded = TransactionBuilder.fromXDR(
      response.envelopeXdr,
      this.options.networkPassphrase,
    );
    const inner = decoded instanceof FeeBumpTransaction ? decoded.innerTransaction : decoded;
    const fee = response.resultXdr.feeCharged().toBigInt();
    if (fee < 0n) throw new Error("transaction audit returned a negative charged fee");
    const tokenTransfers = extractTokenTransfers(response.events.contractEventsXdr);
    return {
      ...common,
      status: response.status === rpc.Api.GetTransactionStatus.SUCCESS ? "SUCCESS" : "FAILED",
      sourceAccount: inner.source,
      sourceSequence: BigInt(inner.sequence),
      feeSource: decoded instanceof FeeBumpTransaction ? decoded.feeSource : inner.source,
      feeBump: decoded instanceof FeeBumpTransaction,
      ledger: BigInt(response.ledger),
      createdAt: new Date(response.createdAt * 1_000).toISOString(),
      actualFeeStroops: fee,
      tokenTransfers,
    };
  }
}
