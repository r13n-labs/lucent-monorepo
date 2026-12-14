import { execFileSync } from "node:child_process";

import { AquariusClient, Asset, NETWORKS, XLM, type Signer } from "@aquariusdefi/sdk";

import deployment from "../config/testnet-xlm.json" with { type: "json" };

const DEFAULT_IDENTITY = "lucent-redemption-bot-v2";
const EXPECTED_PUBLIC_KEY = "GC6ES6MA2TDU3T2KVYPXGBTF3LE3KZQ4RYY2UZCEHRRRZ2MIANBUCKWR";
const TEST_ASSET_ISSUER = "GAHPYWLK6YRN7CVYZOO4H3VDRZ7PVF5UJGLZCSPAEIKJE2XSWF5LAGER";
const TARGET_USDC = 4_200_000n;
const STAR_USD_TO_SELL = 4_500_000n;
const MINIMUM_XLM_RESERVE = 100n * 10_000_000n;

type Balance = { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string };

function stellar(args: string[], options: { input?: string } = {}): string {
  return execFileSync(process.env.STELLAR_BIN ?? "stellar", args, {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    ...options,
  }).trim();
}

function identitySigner(identity: string, publicKey: string): Signer {
  return {
    publicKey: () => publicKey,
    sign: async (transactionXdr: string) =>
      stellar(["tx", "sign", "--sign-with-key", identity, "--network", "testnet"], {
        input: transactionXdr,
      }),
  };
}

async function account(publicKey: string): Promise<{ balances: Balance[] }> {
  const response = await fetch(`${NETWORKS.testnet.horizonUrl}/accounts/${publicKey}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Horizon account lookup failed with HTTP ${response.status}`);
  return (await response.json()) as { balances: Balance[] };
}

function balanceOf(balances: Balance[], asset: Asset): bigint {
  const row = asset.isNative
    ? balances.find((balance) => balance.asset_type === "native")
    : balances.find(
        (balance) => balance.asset_code === asset.code && balance.asset_issuer === asset.issuer,
      );
  return row ? BigInt(row.balance.replace(".", "")) : 0n;
}

function format(amount: bigint): string {
  const padded = amount.toString().padStart(8, "0");
  return `${padded.slice(0, -7)}.${padded.slice(-7)}`;
}

async function main(): Promise<void> {
  const poolId = process.env.REDEMPTION_AQUARIUS_BUY_POOL_ID?.trim();
  const poolHash = process.env.REDEMPTION_AQUARIUS_BUY_POOL_HASH?.trim().toLowerCase();
  if (!poolId || !poolHash || !/^[0-9a-f]{64}$/.test(poolHash)) {
    throw new Error(
      "Set REDEMPTION_AQUARIUS_BUY_POOL_ID and REDEMPTION_AQUARIUS_BUY_POOL_HASH for the reviewed testnet starUSD/USDC pool",
    );
  }
  const identity = process.env.REDEMPTION_TESTNET_IDENTITY?.trim() || DEFAULT_IDENTITY;
  const publicKey = stellar(["keys", "address", identity]);
  if (identity === DEFAULT_IDENTITY && publicKey !== EXPECTED_PUBLIC_KEY) {
    throw new Error("default redemption identity does not match the reviewed test account");
  }
  const apply = process.env.REDEMPTION_PROVISION_APPLY === "true";
  const usdc = Asset.classic("USDC", TEST_ASSET_ISSUER);
  const starUsd = Asset.classic("starUSD", deployment.accounts.star_usd_issuer);
  const before = await account(publicKey);
  const xlmBalance = balanceOf(before.balances, XLM);
  const usdcBalance = balanceOf(before.balances, usdc);
  const starUsdBalance = balanceOf(before.balances, starUsd);
  const deficit = usdcBalance < TARGET_USDC ? TARGET_USDC - usdcBalance : 0n;
  const client = new AquariusClient({
    network: "testnet",
    signer: identitySigner(identity, publicKey),
    timeoutSeconds: 120,
  });
  const pools = deficit > 0n ? await client.pools.forPair(starUsd, usdc) : [];
  const pool = pools.find(
    (candidate) =>
      candidate.address === poolId && Buffer.from(candidate.poolHash).toString("hex") === poolHash,
  );
  if (deficit > 0n && !pool) throw new Error("reviewed starUSD/USDC pool is unavailable");
  const quote = pool
    ? await pool.quote({
        from: starUsd,
        to: usdc,
        amountIn: STAR_USD_TO_SELL,
        slippage: 0.01,
      })
    : null;
  process.stdout.write(
    `${JSON.stringify(
      {
        mode: apply ? "apply" : "dry-run",
        identity,
        publicKey,
        balances: {
          xlm: format(xlmBalance),
          starUsd: format(starUsdBalance),
          usdc: format(usdcBalance),
        },
        targetUsdc: format(TARGET_USDC),
        action: deficit === 0n ? "none" : "sell-prefunded-starUSD-for-USDC",
        quote: quote
          ? {
              pool: poolId,
              starUsdInput: format(quote.amountIn),
              usdcQuotedOutput: format(quote.amountOut),
              usdcMinimumOutput: format(quote.guard),
            }
          : null,
      },
      null,
      2,
    )}\n`,
  );
  if (deficit === 0n) return;
  if (xlmBalance < MINIMUM_XLM_RESERVE) throw new Error("account is below the 100-XLM reserve");
  if (starUsdBalance < STAR_USD_TO_SELL) {
    throw new Error("account does not have enough prefunded starUSD for direct-pool provisioning");
  }
  if (!quote || quote.guard < deficit) {
    throw new Error("direct-pool quote does not cover the required USDC balance");
  }
  if (!apply) {
    process.stdout.write("Dry run complete. Set REDEMPTION_PROVISION_APPLY=true to provision.\n");
    return;
  }
  await client.ensureTrustline(usdc);
  if (!quote) throw new Error("USDC provisioning quote is missing");
  const receipt = await quote.execute();
  const after = await account(publicKey);
  const afterUsdc = balanceOf(after.balances, usdc);
  if (afterUsdc < TARGET_USDC) throw new Error("USDC provisioning did not reach its target");
  process.stdout.write(
    `${JSON.stringify({
      trustline: "present",
      acquisitionTransaction: receipt.txHash,
      usdcBalance: format(afterUsdc),
    })}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(
    `redemption-cycle provisioning failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
