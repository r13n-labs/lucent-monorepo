import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import {
  Account,
  Address,
  Contract,
  Networks,
  Transaction,
  TransactionBuilder,
  rpc,
  scValToNative,
  type Operation,
  type xdr,
} from "@stellar/stellar-sdk";

import { createRpcServer } from "../src/shared/stellar/rpc-server.js";

const hash = process.argv[2] ?? "";
if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("provide a confirmed testnet transaction hash");
const output = process.argv[3] || `data/evidence/atomic-${hash}`;
const deployment = JSON.parse(readFileSync("config/redemption-executor-testnet.json", "utf8")) as {
  contractId: string;
  wasmHash: string;
  constructor: { operator: string; settlement: string; stablecoin: string; collateral: string };
};
const server = createRpcServer({ url: "https://soroban-testnet.stellar.org", timeoutMs: 15_000 });
const json = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2);
const [observation, horizonResponse, wasm] = await Promise.all([
  server.getTransaction(hash),
  fetch(`https://horizon-testnet.stellar.org/transactions/${hash}`, {
    signal: AbortSignal.timeout(15000),
  }),
  server.getContractWasmByContractId(deployment.contractId),
]);
if (!horizonResponse.ok) throw new Error(`Horizon returned HTTP ${horizonResponse.status}`);
const horizon = (await horizonResponse.json()) as Record<string, any>;
if (
  observation.status !== rpc.Api.GetTransactionStatus.SUCCESS ||
  observation.txHash !== hash ||
  !horizon.successful ||
  horizon.hash !== hash ||
  horizon.operation_count !== 1 ||
  horizon.ledger !== observation.ledger
)
  throw new Error("RPC and Horizon do not agree on a successful one-operation transaction");
if (createHash("sha256").update(wasm).digest("hex") !== deployment.wasmHash)
  throw new Error("deployed executor code changed");
const tx = TransactionBuilder.fromXDR(
  observation.envelopeXdr.toXDR("base64"),
  Networks.TESTNET,
) as Transaction;
if (
  tx.hash().toString("hex") !== hash ||
  tx.source !== deployment.constructor.operator ||
  tx.operations.length !== 1
)
  throw new Error("unexpected transaction hash, source or operation count");
const op = tx.operations[0] as Operation.InvokeHostFunction;
if (op.type !== "invokeHostFunction" || op.func.switch().name !== "hostFunctionTypeInvokeContract")
  throw new Error("expected one contract invocation");
const call = op.func.invokeContract();
if (
  Address.fromScAddress(call.contractAddress()).toString() !== deployment.contractId ||
  call.functionName().toString() !== "execute"
)
  throw new Error("transaction did not execute the reviewed contract");
if (
  observation.resultXdr.toXDR("base64") !== horizon.result_xdr ||
  observation.envelopeXdr.toXDR("base64") !== horizon.envelope_xdr
)
  throw new Error("RPC and Horizon receipt bytes differ");
const receipt = scValToNative(observation.returnValue as xdr.ScVal) as {
  profit: bigint;
  nonce: bigint;
  stablecoin_bought: bigint;
  stablecoin_redeemed: bigint;
  settlement_received: bigint;
  settlement_spent: bigint;
  collateral_received: bigint;
};
const meta = observation.resultMetaXdr;
if (![3, 4].includes(meta.switch())) throw new Error("unsupported transaction metadata version");
const changes = (meta.switch() === 4 ? meta.v4() : meta.v3())
  .operations()
  .flatMap((operation) => operation.changes());
type Balance = { before: bigint; after: bigint };
const balances: Record<string, Balance> = {};
for (const change of changes) {
  const type = change.switch().name;
  if (!["ledgerEntryState", "ledgerEntryCreated", "ledgerEntryUpdated"].includes(type)) continue;
  const data = (change.value() as xdr.LedgerEntry).data();
  if (data.switch().name !== "contractData") continue;
  const item = data.contractData();
  const key = scValToNative(item.key());
  if (!Array.isArray(key) || key[0] !== "Balance" || key[1] !== deployment.contractId) continue;
  const token = Address.fromScAddress(item.contract()).toString();
  const value = scValToNative(item.val());
  if (typeof value.amount !== "bigint") throw new Error("invalid SAC balance metadata");
  const balance = balances[token] ?? ({} as Balance);
  if (type === "ledgerEntryState") balance.before = value.amount;
  else {
    balance.after = value.amount;
    if (type === "ledgerEntryCreated") balance.before = 0n;
  }
  balances[token] = balance;
}
const usdc = balances[deployment.constructor.settlement];
const stable = balances[deployment.constructor.stablecoin];
const xlm = balances[deployment.constructor.collateral];
if (
  !usdc ||
  !stable ||
  !xlm ||
  usdc.after - usdc.before !== receipt.profit ||
  receipt.profit <= 0n ||
  stable.after - stable.before !== receipt.stablecoin_bought - receipt.stablecoin_redeemed ||
  xlm.after !== xlm.before ||
  receipt.settlement_received - receipt.settlement_spent !== receipt.profit
)
  throw new Error("receipt does not match transaction metadata balance changes");
const source = await server.getAccount(deployment.constructor.operator);
async function read(method: string) {
  const transaction = new TransactionBuilder(
    new Account(source.accountId(), source.sequenceNumber()),
    { fee: "100", networkPassphrase: Networks.TESTNET },
  )
    .addOperation(new Contract(deployment.contractId).call(method))
    .setTimeout(0)
    .build();
  const result = await server.simulateTransaction(transaction);
  if (!rpc.Api.isSimulationSuccess(result) || rpc.Api.isSimulationRestore(result) || !result.result)
    throw new Error(`could not read ${method}`);
  return scValToNative(result.result.retval);
}
const [paused, nonce] = await Promise.all([read("paused"), read("nonce")]);
if (nonce < receipt.nonce) throw new Error("live executor nonce is behind the receipt");
const fee = observation.resultXdr.feeCharged().toBigInt();
const estimatedFeeCost =
  (fee * receipt.settlement_received + receipt.collateral_received - 1n) /
  receipt.collateral_received;
const evidence = {
  verifiedAt: new Date().toISOString(),
  network: "testnet",
  transactionHash: hash,
  explorer: `https://stellar.expert/explorer/testnet/tx/${hash}`,
  ledger: observation.ledger,
  createdAt: horizon.created_at,
  successful: true,
  operationCount: 1,
  function: "execute",
  executor: deployment.contractId,
  wasmHash: deployment.wasmHash,
  operator: tx.source,
  receipt,
  balances,
  actualNetworkFeeXlmBaseUnits: fee,
  estimatedFeeCostUsdcBaseUnits: estimatedFeeCost,
  estimatedNetProfitUsdcBaseUnits: receipt.profit - estimatedFeeCost,
  feeConversion:
    "realized collateral-to-USDC sale rate, rounded up; an estimate, not an actual USDC fee",
  currentState: { paused, nonce },
  limitations:
    "testnet assets and mock oracle; proves atomic execution, not production profitability",
};
mkdirSync(output, { recursive: true, mode: 0o700 });
writeFileSync(`${output}/verified.json`, `${json(evidence)}\n`, { mode: 0o600 });
writeFileSync(`${output}/horizon-transaction.json`, `${json(horizon)}\n`, { mode: 0o600 });
writeFileSync(
  `${output}/rpc-transaction.json`,
  `${json({ status: observation.status, txHash: observation.txHash, ledger: observation.ledger, returnValue: receipt, envelopeXdr: observation.envelopeXdr.toXDR("base64"), resultXdr: observation.resultXdr.toXDR("base64"), resultMetaXdr: observation.resultMetaXdr.toXDR("base64") })}\n`,
  { mode: 0o600 },
);
process.stdout.write(`${json(evidence)}\n`);
