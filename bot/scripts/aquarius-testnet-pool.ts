import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  AquariusClient,
  Asset,
  NETWORKS,
  XLM,
  sortTokenIds,
  type Pool,
  type Quote,
  type Signer,
} from "@aquariusdefi/sdk";

const TEST_ASSET_ISSUER = "GAHPYWLK6YRN7CVYZOO4H3VDRZ7PVF5UJGLZCSPAEIKJE2XSWF5LAGER";
const EXPECTED_ROUTER = "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD";
const DEFAULT_LP_IDENTITY = "lucent-journey-c-v1";
const DEFAULT_SEED = 50n * 10_000_000n;
const DEFAULT_AQUA_BUFFER = 1n * 10_000_000n;
const DEFAULT_MIN_XLM_RESERVE = 5n * 10_000_000n;
const STABLE_FEE_FRACTION = 10;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function baseUnits(name: string, fallback: bigint): bigint {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) {
    throw new Error(`${name} must be a positive integer in 7-decimal base units`);
  }
  return BigInt(raw);
}

function parseCliOutput(output: string): unknown {
  const lines = output
    .split("\n")
    .map((line: string) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index] as string);
    } catch {
      // Stellar CLI can mix progress messages with its final JSON value.
    }
  }
  throw new Error(`Stellar CLI returned no JSON value: ${output.slice(-500)}`);
}

function stellar(args: string[], options: { input?: string } = {}): string {
  try {
    return execFileSync(process.env.STELLAR_BIN ?? "stellar", args, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    const failure = error as { stderr?: { toString(): string }; stdout?: { toString(): string } };
    const stderr = failure?.stderr?.toString?.().trim();
    const stdout = failure?.stdout?.toString?.().trim();
    throw new Error(
      `stellar ${args.slice(0, 3).join(" ")} failed${stderr ? `: ${stderr}` : stdout ? `: ${stdout}` : ""}`,
      { cause: error },
    );
  }
}

async function invoke({
  identity,
  contract,
  method,
  args = [],
  send = false,
}: {
  identity: string;
  contract: string;
  method: string;
  args?: string[];
  send?: boolean;
}): Promise<unknown> {
  const command = [
    "contract",
    "invoke",
    "--no-cache",
    "--network",
    "testnet",
    "--source-account",
    identity,
    "--id",
    contract,
    `--send=${send ? "yes" : "no"}`,
    "--",
    method,
    ...args,
  ];
  const attempts = send ? 1 : 4;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return parseCliOutput(stellar(command));
    } catch (error) {
      if (attempt === attempts) throw error;
      await new Promise((done) => setTimeout(done, attempt * 500));
    }
  }
}

function identitySigner(identity: string, publicKey: string): Signer {
  return {
    publicKey: () => publicKey,
    sign: async (transactionXdr: string) =>
      stellar(["tx", "sign", "--sign-with-key", identity, "--network", "testnet"], {
        input: transactionXdr,
      }).trim(),
  };
}

type Balance = { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string };

async function accountBalances(publicKey: string): Promise<Balance[]> {
  const response = await fetch(`${NETWORKS.testnet.horizonUrl}/accounts/${publicKey}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Horizon account lookup failed with HTTP ${response.status}`);
  }
  const account = (await response.json()) as { balances: Balance[] };
  return account.balances;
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

async function quoteDeficit(
  client: AquariusClient,
  asset: Asset,
  current: bigint,
  target: bigint,
): Promise<Quote | null> {
  if (current >= target) return null;
  return client.quote({
    from: XLM,
    to: asset,
    amountOut: target - current,
    slippage: 0.02,
  });
}

async function writePoolEvidence(
  pool: Pool,
  publicKey: string,
  depositHash: string | null = null,
): Promise<void> {
  const [reserves, totalShares, lpShares] = await Promise.all([
    pool.reserves(),
    pool.totalShares(),
    pool.shareBalance(publicKey),
  ]);
  process.stdout.write(
    `${JSON.stringify(
      {
        pool: pool.address,
        type: pool.type,
        feeBps: pool.feeBps,
        tokens: pool.tokens,
        reserves: reserves.map((amount: bigint) => amount.toString()),
        totalShares: totalShares.toString(),
        lpShares: lpShares.toString(),
        depositHash,
      },
      null,
      2,
    )}\n`,
  );
}

async function main(): Promise<void> {
  if (NETWORKS.testnet.router !== EXPECTED_ROUTER) {
    throw new Error("Aquarius SDK testnet router does not match the reviewed deployment");
  }

  const apply = process.env.AQUARIUS_APPLY === "true";
  const manifestPath = resolve(required("LUCENT_DEPLOYMENT_FILE"));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.network !== "testnet") {
    throw new Error(`expected a Lucent testnet manifest, received ${manifest.network}`);
  }

  const identity = process.env.AQUARIUS_LP_IDENTITY?.trim() || DEFAULT_LP_IDENTITY;
  const publicKey = stellar(["keys", "address", identity]).trim();
  const starUsd = Asset.classic(manifest.assets.star_usd.code, manifest.accounts.star_usd_issuer);
  const usdc = Asset.classic("USDC", TEST_ASSET_ISSUER);
  const aqua = Asset.classic("AQUA", TEST_ASSET_ISSUER);
  const starSeed = baseUnits("AQUARIUS_STARUSD_SEED_BASE_UNITS", DEFAULT_SEED);
  const usdcSeed = baseUnits("AQUARIUS_USDC_SEED_BASE_UNITS", DEFAULT_SEED);

  if (starUsd.contractId(NETWORKS.testnet.passphrase) !== manifest.assets.star_usd.sac) {
    throw new Error("manifest starUSD classic asset does not derive to its recorded SAC");
  }

  const paymentToken = String(
    await invoke({
      identity,
      contract: EXPECTED_ROUTER,
      method: "get_init_pool_payment_token",
    }),
  );
  const paymentAmount = BigInt(
    String(
      await invoke({
        identity,
        contract: EXPECTED_ROUTER,
        method: "get_stable_pool_payment_amount",
      }),
    ),
  );
  if (paymentToken !== aqua.contractId(NETWORKS.testnet.passphrase)) {
    throw new Error(`unexpected Aquarius pool-payment token ${paymentToken}`);
  }

  const client = new AquariusClient({
    network: "testnet",
    signer: identitySigner(identity, publicKey),
    timeoutSeconds: 300,
  });
  let balances = await accountBalances(publicKey);
  const currentStar = balanceOf(balances, starUsd);
  const currentUsdc = balanceOf(balances, usdc);
  const currentAqua = balanceOf(balances, aqua);
  const currentXlm = balanceOf(balances, XLM);
  const existingPools = await client.pools.forPair(starUsd, usdc);
  const reviewedPool = existingPools.find(
    (candidate) => candidate.type === "stable" && candidate.feeBps === STABLE_FEE_FRACTION,
  );
  const existingShares = reviewedPool ? await reviewedPool.totalShares() : 0n;
  const needsCreation = !reviewedPool;
  const needsSeed = needsCreation || existingShares === 0n;
  const [aquaQuote, usdcQuote] = await Promise.all([
    needsCreation
      ? quoteDeficit(client, aqua, currentAqua, paymentAmount + DEFAULT_AQUA_BUFFER)
      : null,
    needsSeed ? quoteDeficit(client, usdc, currentUsdc, usdcSeed) : null,
  ]);
  const minimumXlmReserve = baseUnits(
    "AQUARIUS_MIN_XLM_RESERVE_BASE_UNITS",
    DEFAULT_MIN_XLM_RESERVE,
  );
  const maximumXlmSpend = (aquaQuote?.guard ?? 0n) + (usdcQuote?.guard ?? 0n);

  const preflight = {
    mode: apply ? "apply" : "dry-run",
    manifest: manifestPath,
    lpIdentity: identity,
    lpPublicKey: publicKey,
    router: EXPECTED_ROUTER,
    pair: {
      starUsd: starUsd.contractId(NETWORKS.testnet.passphrase),
      usdc: usdc.contractId(NETWORKS.testnet.passphrase),
    },
    balances: {
      xlm: format(currentXlm),
      starUsd: format(currentStar),
      usdc: format(currentUsdc),
      aqua: format(currentAqua),
    },
    seed: { starUsd: format(starSeed), usdc: format(usdcSeed) },
    poolCreationPayment: { aqua: format(paymentAmount) },
    action: needsCreation ? "create-and-seed" : needsSeed ? "seed-empty-pool" : "none",
    acquisition: {
      aquaXlmMaximum: aquaQuote ? format(aquaQuote.guard) : "0.0000000",
      usdcXlmMaximum: usdcQuote ? format(usdcQuote.guard) : "0.0000000",
      minimumRemainingXlm: format(minimumXlmReserve),
    },
    existingPools: existingPools.map((pool) => ({
      address: pool.address,
      type: pool.type,
      feeBps: pool.feeBps,
    })),
  };
  process.stdout.write(`${JSON.stringify(preflight, null, 2)}\n`);

  if (!needsSeed) {
    process.stdout.write("Reviewed stable pool is already seeded; no transaction is required.\n");
    await writePoolEvidence(reviewedPool, publicKey);
    return;
  }
  if (currentStar < starSeed) {
    throw new Error(`LP has ${format(currentStar)} starUSD but ${format(starSeed)} is required`);
  }
  if (currentXlm < maximumXlmSpend + minimumXlmReserve) {
    throw new Error(
      `LP needs ${format(maximumXlmSpend + minimumXlmReserve)} XLM to preserve the configured reserve`,
    );
  }
  if (!apply) {
    process.stdout.write("Dry run complete. Set AQUARIUS_APPLY=true to submit transactions.\n");
    return;
  }

  if (needsCreation) await client.ensureTrustline(aqua);
  await client.ensureTrustline(usdc);
  await client.ensureTrustline(starUsd);

  if (aquaQuote) {
    const receipt = await aquaQuote.execute();
    process.stdout.write(`Acquired AQUA: ${receipt.txHash}\n`);
  }
  if (usdcQuote) {
    const receipt = await usdcQuote.execute();
    process.stdout.write(`Acquired USDC: ${receipt.txHash}\n`);
  }

  balances = await accountBalances(publicKey);
  if (needsCreation && balanceOf(balances, aqua) < paymentAmount) {
    throw new Error("AQUA acquisition did not cover the live pool-creation payment");
  }
  if (balanceOf(balances, usdc) < usdcSeed) {
    throw new Error("USDC acquisition did not cover the configured seed amount");
  }

  let pool = reviewedPool;
  if (!pool) {
    const tokens = sortTokenIds([
      starUsd.contractId(NETWORKS.testnet.passphrase),
      usdc.contractId(NETWORKS.testnet.passphrase),
    ]);
    const created = await invoke({
      identity,
      contract: EXPECTED_ROUTER,
      method: "init_stableswap_pool",
      args: [
        "--user",
        publicKey,
        "--tokens",
        JSON.stringify(tokens),
        "--fee_fraction",
        String(STABLE_FEE_FRACTION),
      ],
      send: true,
    });
    process.stdout.write(`Created stable pool: ${JSON.stringify(created)}\n`);
    const pools = await client.pools.forPair(starUsd, usdc);
    pool = pools.find(
      (candidate) => candidate.type === "stable" && candidate.feeBps === STABLE_FEE_FRACTION,
    );
  }
  if (!pool) {
    throw new Error("reviewed 10 bps stable pool was not discoverable after creation");
  }

  const sharesBefore = await pool.totalShares();
  let depositHash = null;
  if (sharesBefore === 0n) {
    const receipt = await pool.deposit({
      amounts: [
        [starUsd, starSeed],
        [usdc, usdcSeed],
      ],
      slippage: 0.01,
    });
    depositHash = receipt.txHash;
    process.stdout.write(`Seeded pool: ${receipt.txHash}\n`);
  }

  await writePoolEvidence(pool, publicKey, depositHash);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
