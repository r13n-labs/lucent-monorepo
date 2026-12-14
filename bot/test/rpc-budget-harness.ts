import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const botRoot = resolve(import.meta.dirname, "..");
const mainnetManifest = resolve(botRoot, "../deployments/mainnet-xlm.json");

/** The `KEY=VALUE` lines of a `config/*.env.example` file (comments and blanks skipped). */
export function parseEnvExample(name: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(resolve(botRoot, "config", name), "utf8").split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (!match) continue;
    let value = match[2] ?? "";
    if (/^".*"$/.test(value)) value = value.slice(1, -1);
    env[match[1] ?? ""] = value;
  }
  return env;
}

/** The mainnet example env of a keeper with the placeholders a loader needs to start. */
export function mainnetEnv(
  example:
    | "mainnet-liquidation.env.example"
    | "mainnet-redemption.env.example"
    | "mainnet-ttl.env.example",
  dataPath: string,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const env = parseEnvExample(example);
  return {
    ...env,
    LUCENT_DEPLOYMENT_FILE: mainnetManifest,
    LUCENT_RPC_URLS: "https://mainnet-rpc.example.org/secret-path",
    LUCENT_SUBMIT_RPC_URL: "https://mainnet-rpc.example.org/secret-path",
    DATA_PATH: dataPath,
    REDEMPTION_DATA_PATH: dataPath,
    TTL_DATA_PATH: dataPath,
    ...overrides,
  };
}

import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Spec } from "@stellar/stellar-sdk/contract";

import type { NormalizedDeployment as LiquidationDeployment } from "../src/liquidation/config/types.js";
import { Client as BranchManagerClient } from "../src/shared/stellar/generated/branch_manager/src/index.js";
import { Client as CollateralRegistryClient } from "../src/shared/stellar/generated/collateral_registry/src/index.js";
import { Client as SortedTrovesClient } from "../src/shared/stellar/generated/sorted_troves/src/index.js";
import { Client as TroveManagerClient } from "../src/shared/stellar/generated/trove_manager/src/index.js";
import { Client as ProductionPriceFeedClient } from "../src/shared/stellar/generated/xlm_usd_price_feed/src/index.js";
import { MAINNET_CONTRACTS } from "../src/shared/stellar/supported-contracts.js";
import { FakeSorobanRpc, nativeFor, wasmWithSpec } from "./fake-soroban-rpc.js";

export const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";

type Contracts = LiquidationDeployment["branches"][number]["contracts"];

function specOf(client: unknown): Spec {
  if (typeof client !== "object" || client === null || !("spec" in client)) {
    throw new Error("client has no spec");
  }
  if (!(client.spec instanceof Spec)) throw new Error("client spec is malformed");
  return client.spec;
}

const clientOptions = (contractId: string) => ({
  contractId,
  networkPassphrase: MAINNET_PASSPHRASE,
  rpcUrl: "http://127.0.0.1:1",
  allowHttp: true,
});

/** The BranchManager ABI with the mainnet-v1 `fetch_price`, as the reviewed Wasm would carry. */
function reviewedBranchManagerSpec(contractId: string): { spec: Spec; wasm: Buffer } {
  const legacy = specOf(new BranchManagerClient(clientOptions(contractId)));
  const udt = (name: string) => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
  const field = (name: string, type: xdr.ScSpecTypeDef) =>
    new xdr.ScSpecUdtStructFieldV0({ doc: "", name, type });
  const entries = [
    ...legacy.entries,
    xdr.ScSpecEntry.scSpecEntryUdtStructV0(
      new xdr.ScSpecUdtStructV0({
        doc: "",
        lib: "",
        name: "PriceData",
        fields: [
          field("price", xdr.ScSpecTypeDef.scSpecTypeI128()),
          field("updated_at", xdr.ScSpecTypeDef.scSpecTypeU64()),
        ],
      }),
    ),
    xdr.ScSpecEntry.scSpecEntryUdtStructV0(
      new xdr.ScSpecUdtStructV0({
        doc: "",
        lib: "",
        name: "PriceFetchResult",
        fields: [
          field("new_failure", xdr.ScSpecTypeDef.scSpecTypeBool()),
          field("price", udt("PriceData")),
        ],
      }),
    ),
    xdr.ScSpecEntry.scSpecEntryFunctionV0(
      new xdr.ScSpecFunctionV0({
        doc: "",
        name: "fetch_price",
        inputs: [],
        outputs: [
          xdr.ScSpecTypeDef.scSpecTypeResult(
            new xdr.ScSpecTypeResult({
              okType: udt("PriceFetchResult"),
              errorType: xdr.ScSpecTypeDef.scSpecTypeError(),
            }),
          ),
        ],
      }),
    ),
  ];
  const spec = new Spec(entries);
  return { spec, wasm: wasmWithSpec(entries) };
}

const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const ACTIVE = { tag: "Active", values: undefined } as const;

/** One XLM branch with one Active trove, the shape mainnet has today. */
export function installBranchWorld(
  fake: FakeSorobanRpc,
  contracts: Contracts,
  options: { troveId: number; price: bigint; liveNow: bigint; pauseGuardian?: string },
): void {
  const branchManager = reviewedBranchManagerSpec(contracts.branchManager);
  fake.setWasm(MAINNET_CONTRACTS.branchManager.hashes[0] ?? "", branchManager.wasm);
  fake.setSpec(contracts.branchManager, branchManager.spec);
  fake.setSpec(
    contracts.troveManager,
    specOf(new TroveManagerClient(clientOptions(contracts.troveManager))),
  );
  fake.setSpec(
    contracts.sortedTroves,
    specOf(new SortedTrovesClient(clientOptions(contracts.sortedTroves))),
  );
  fake.setSpec(
    contracts.priceFeed,
    specOf(new ProductionPriceFeedClient(clientOptions(contracts.priceFeed))),
  );

  const bm = contracts.branchManager;
  const bmSpec = branchManager.spec;
  fake.setReturn(bm, "version", 1);
  fake.setReturn(
    bm,
    "risk_parameters",
    nativeFor(bmSpec, "risk_parameters", { minimum_collateral_ratio: 132_000_000_000_000n }),
  );
  fake.setReturn(bm, "shutdown_time", 0n);
  fake.setReturn(bm, "bootstrapping", false);
  fake.setReturn(bm, "minting_debt_allowed", true);
  fake.setReturn(bm, "pause_guardian", options.pauseGuardian ?? Keypair.random().publicKey());
  fake.setReturn(bm, "fetch_price", {
    new_failure: false,
    price: { price: options.price, updated_at: options.liveNow },
  });
  fake.setReturn(
    bm,
    "redemption_state",
    nativeFor(bmSpec, "redemption_state", {
      price: options.price,
      redeemable: true,
      total_debt: 1_000_0000000n,
      unbacked_debt: 1_000_0000000n,
      redemption_fee_floor: 500_000_000_000n,
    }),
  );
  fake.setReturn(bm, "redemption_price", options.price);

  const tm = contracts.troveManager;
  const tmSpec = specOf(new TroveManagerClient(clientOptions(tm)));
  fake.setReturn(tm, "version", 1);
  fake.setReturn(tm, "active_count", 1n);
  fake.setReturn(tm, "last_zombie_trove", undefined);
  fake.setHandler(tm, "latest_trove", () => {
    return nativeFor(tmSpec, "latest_trove", {
      entire_collateral: 50_000_0000000n,
      entire_debt: 1_000_0000000n,
      trove: {
        id: options.troveId,
        annual_interest_rate: 50_000_000_000_000n,
        status: ACTIVE,
        updated_at: options.liveNow,
      },
    });
  });

  const st = contracts.sortedTroves;
  fake.setReturn(st, "version", 1);
  fake.setReturn(st, "head", options.troveId);
  fake.setReturn(st, "size", 1n);
  fake.setReturn(st, "next", undefined);

  fake.setReturn(contracts.priceFeed, "version", 1);
  fake.setReturn(contracts.stabilityPool, "total_deposits", i128(500_000_0000000n));
}

export function installRegistryWorld(
  fake: FakeSorobanRpc,
  registryId: string,
  starUsd: string,
  collateral: string,
  contracts: Contracts,
  registryVersion: number,
): void {
  const registry = specOf(new CollateralRegistryClient(clientOptions(registryId)));
  fake.setSpec(registryId, registry);
  fake.setReturn(registryId, "version", registryVersion);
  fake.setReturn(registryId, "star_usd", starUsd);
  fake.setReturn(registryId, "get_tokens", [collateral]);
  fake.setReturn(registryId, "base_rate", 5_000_000_000_000n);
  fake.setReturn(registryId, "decayed_base_rate", 5_000_000_000_000n);
  fake.setReturn(registryId, "redemption_iteration_limit", 200);
  fake.setReturn(registryId, "get_branch", {
    token: collateral,
    branch_manager: contracts.branchManager,
    trove_manager: contracts.troveManager,
    active_pool: contracts.activePool,
    borrower_operations: contracts.borrowerOperations,
    stability_pool: contracts.stabilityPool,
    trove_nft: contracts.troveNft,
  });
  fake.setReturn(registryId, "is_branch_active", true);
  fake.setReturn(registryId, "preview_branch_redemption_rate", 5_500_000_000_000n);
}
