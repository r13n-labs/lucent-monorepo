import { StellarDatasourceKind, StellarHandlerKind, StellarProject, SubqlRuntimeDatasource } from "@subql/types-stellar";
import { ADDRESSES } from "./src/config";

// Capture all events from each trusted contract exactly once. The central
// dispatcher verifies the emitting contract's role before changing projections.
//
// The native XLM SAC is deliberately NOT watched. It is the network-wide token
// contract, so every account's fees and transfers emit there — 99.998% of
// indexed events came from it, none of them routed to any handler, and it cost
// ~450MB/day of storage. Collateral movement is already tracked authoritatively
// through the active pool's collateral/deposited and collateral/withdrawn
// events, which carry accounted balances. starUSD's SAC stays: it is the only
// source of supply, since star_usd_controller emits no events of its own.
const contracts = [...new Set([...Object.values(ADDRESSES.contracts),
  ADDRESSES.assets.starUsdSac])];

const project: StellarProject = {
  specVersion: "1.0.0", name: "lucent-subgraph", version: "0.1.0",
  runner: { node: { name: "@subql/node-stellar", version: "6.2.0" },
    query: { name: "@subql/query", version: "2.25.0" } },
  description: "Lucent event history and ledger-stamped live observations, indexed entirely by SubQuery",
  schema: { file: "./schema.graphql" },
  network: {
    chainId: ADDRESSES.passphrase,
    endpoint: [process.env.LUCENT_HORIZON_URL ?? ADDRESSES.horizonUrl],
    sorobanEndpoint: process.env.LUCENT_RPC_URL ?? ADDRESSES.rpcUrl,
  },
  templates: [{ name: "BranchContract", kind: StellarDatasourceKind.Runtime,
    mapping: { file: "./dist/index.js", handlers: [{ handler: "handleEvent", kind: StellarHandlerKind.Event, filter: {} }] } }],
  dataSources: [
    ...contracts.map((contractId): SubqlRuntimeDatasource => ({ kind: StellarDatasourceKind.Runtime, startBlock: ADDRESSES.startBlock,
      mapping: { file: "./dist/index.js", handlers: [{ handler: "handleEvent", kind: StellarHandlerKind.Event, filter: { contractId } }] } })),
    { kind: StellarDatasourceKind.Runtime, startBlock: ADDRESSES.startBlock,
      mapping: { file: "./dist/index.js", handlers: [{ handler: "handleEnsureBootstrap", kind: StellarHandlerKind.Block, filter: {} }] } },
  ],
};
export default project;
