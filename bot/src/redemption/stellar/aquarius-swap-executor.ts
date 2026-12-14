import { createHash } from "node:crypto";

import {
  Address,
  Contract,
  Keypair,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import { assertNonNegativeI128 } from "../../shared/domain/precision.js";
import type { FeePolicy } from "../../shared/domain/transaction-policy.js";
import {
  FeeCapExceededError,
  assertFeeCap,
  chooseInclusionFee,
} from "../../shared/domain/transaction-policy.js";
import { safeJson } from "../../shared/serialization/json.js";
import { ledgerCloseTime } from "../../shared/stellar/ledger-time.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { submitRpcServer } from "../../shared/stellar/rpc-pool.js";
import {
  resolveTransaction,
  submitTransaction,
  decodePersistedTransaction,
} from "../../shared/stellar/transaction-lifecycle.js";
import { assertResolutionRpcReady } from "../../shared/stellar/transaction-resolution.js";
import type { AquariusCycleConfig } from "../config/schema.js";
import type { Ed25519Signer } from "../ports/ed25519-signer.js";
import type {
  ChainedSwapQuoteRequest,
  DirectSwapQuoteRequest,
  PreparedSwap,
  SignedSwap,
  SwapExecutor,
  SwapQuote,
  SwapResolution,
  SwapResolutionInput,
  SwapRouteHop,
  SwapSubmission,
} from "../ports/swap-executor.js";
import { SwapEnvelopeIntegrityError, SwapPreparationError } from "../ports/swap-executor.js";
import { signDigestVerified, transactionSigningIntent } from "./ed25519-signer.js";

type PreparedInternal = {
  baseTransaction: Transaction;
  simulation: rpc.Api.SimulateTransactionSuccessResponse;
  expectedAuth: readonly xdr.SorobanAuthorizationEntry[];
};

type FindPathResponse = {
  success?: boolean;
  amount?: string | number;
  pools?: unknown;
  swap_chain_xdr?: unknown;
};

export type AquariusSwapExecutorOptions = {
  deployment: NormalizedDeployment;
  aquarius: AquariusCycleConfig;
  signer: Ed25519Signer | null;
  sourcePublicKey?: string;
  /** Contract-owned inventory; the source account still pays network fees. */
  inventoryAddress?: string;
  submitHeaders: Record<string, string>;
  feePolicy: FeePolicy;
  transactionTimeoutSeconds: number;
  submitRpcTimeoutMs?: number;
  /** The process's pool for the pinned submit endpoint; see `submitRpcServer`. */
  submitRpcPool?: RpcPool;
  resolutionRpcPool?: RpcPool;
  resolutionRpcQuorum?: number;
};

async function readResponseTextLimited(response: Response, maximumBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    bytes += item.value.byteLength;
    if (bytes > maximumBytes) {
      await reader.cancel();
      throw new SwapPreparationError("Aquarius find-path response is too large", "quote_invalid");
    }
    chunks.push(Buffer.from(item.value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function u128(value: bigint): xdr.ScVal {
  if (value <= 0n) throw new RangeError("swap amount must be positive");
  return nativeToScVal(value, { type: "u128" });
}

export function parseAquariusAmount(value: unknown): bigint {
  let amount: bigint;
  if (typeof value === "string" && /^\d{1,40}$/.test(value)) {
    amount = BigInt(value);
  } else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    amount = BigInt(value);
  } else {
    throw new SwapPreparationError(
      "Aquarius quote amount is not a precision-safe integer",
      "quote_invalid",
    );
  }
  try {
    assertNonNegativeI128(amount, "Aquarius quote output");
  } catch {
    throw new SwapPreparationError(
      "Aquarius quote output exceeds token amount bounds",
      "quote_invalid",
    );
  }
  return amount;
}

function authorizedInvocation(
  contractId: string,
  functionName: string,
  args: readonly xdr.ScVal[],
  subInvocations: readonly xdr.SorobanAuthorizedInvocation[] = [],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contractId).toScAddress(),
        functionName,
        args: [...args],
      }),
    ),
    subInvocations: [...subInvocations],
  });
}

function sourceAccountEntry(
  rootInvocation: xdr.SorobanAuthorizedInvocation,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation,
  });
}

function sortContractIds(contractIds: readonly string[]): string[] {
  return [...contractIds].sort((left, right) =>
    Buffer.compare(
      Buffer.from(StrKey.decodeContract(left)),
      Buffer.from(StrKey.decodeContract(right)),
    ),
  );
}

function poolMap(value: xdr.ScVal): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of value.map() ?? []) {
    const hash = Buffer.from(entry.key().bytes()).toString("hex");
    const address = Address.fromScAddress(entry.val().address()).toString();
    result.set(hash, address);
  }
  return result;
}

export function parseAquariusSwapChain(
  swapChainXdr: string,
  poolIds: readonly string[],
  expectedInput: string,
  expectedOutput: string,
): SwapRouteHop[] {
  let root: xdr.ScVal;
  try {
    root = xdr.ScVal.fromXDR(swapChainXdr, "base64");
  } catch {
    throw new SwapPreparationError("Aquarius returned invalid swap-chain XDR", "quote_invalid");
  }
  try {
    const entries = root.vec();
    if (!entries || entries.length === 0 || entries.length !== poolIds.length) {
      throw new SwapPreparationError(
        "Aquarius route and swap-chain lengths differ",
        "quote_invalid",
      );
    }
    let currentToken = expectedInput;
    const route: SwapRouteHop[] = [];
    entries.forEach((entry, index) => {
      const tuple = entry.vec();
      const pair = tuple?.[0]?.vec();
      const hashValue = tuple?.[1];
      const outputValue = tuple?.[2];
      if (
        !tuple ||
        tuple.length !== 3 ||
        !pair ||
        pair.length !== 2 ||
        !hashValue ||
        !outputValue
      ) {
        throw new SwapPreparationError(
          "Aquarius swap-chain contains a malformed hop",
          "quote_invalid",
        );
      }
      const pairTokens = pair.map((token) => Address.fromScAddress(token.address()).toString());
      const outputToken = Address.fromScAddress(outputValue.address()).toString();
      const hash = Buffer.from(hashValue.bytes()).toString("hex");
      if (
        !pairTokens.includes(currentToken) ||
        !pairTokens.includes(outputToken) ||
        outputToken === currentToken
      ) {
        throw new SwapPreparationError(
          "Aquarius swap-chain is not token-contiguous",
          "quote_invalid",
        );
      }
      const poolId = poolIds[index];
      if (!poolId || !StrKey.isValidContract(poolId)) {
        throw new SwapPreparationError(
          "Aquarius route contains an invalid pool ID",
          "quote_invalid",
        );
      }
      route.push({ poolId, poolHash: hash, tokenIn: currentToken, tokenOut: outputToken });
      currentToken = outputToken;
    });
    if (currentToken !== expectedOutput) {
      throw new SwapPreparationError("Aquarius route ends at an unexpected token", "quote_invalid");
    }
    return route;
  } catch (error) {
    if (error instanceof SwapPreparationError) throw error;
    throw new SwapPreparationError(
      "Aquarius swap-chain contains malformed typed values",
      "quote_invalid",
    );
  }
}

export function assertAquariusQuoteShape(
  quote: SwapQuote,
  deployment: Pick<NormalizedDeployment, "nativeXlmSac" | "starUsd">,
  aquarius: AquariusCycleConfig,
  nowMs = Date.now(),
): void {
  const fail = (
    message: string,
    classification: "quote_invalid" | "quote_expired" = "quote_invalid",
  ): never => {
    throw new SwapPreparationError(message, classification);
  };
  if (
    !StrKey.isValidContract(quote.inputToken) ||
    !StrKey.isValidContract(quote.outputToken) ||
    quote.inputToken === quote.outputToken
  ) {
    fail("swap quote contains invalid token contracts");
  }
  try {
    assertNonNegativeI128(quote.amountIn, "swap input");
    assertNonNegativeI128(quote.quotedAmountOut, "quoted swap output");
    assertNonNegativeI128(quote.minimumAmountOut, "minimum swap output");
  } catch {
    fail("swap quote amounts exceed token amount bounds");
  }
  if (
    quote.amountIn <= 0n ||
    quote.quotedAmountOut <= 0n ||
    quote.minimumAmountOut <= 0n ||
    quote.minimumAmountOut > quote.quotedAmountOut
  ) {
    fail("swap quote contains inconsistent amount bounds");
  }
  const quotedAtMs = Date.parse(quote.quotedAt);
  if (!Number.isFinite(quotedAtMs)) fail("swap quote has an invalid timestamp");
  if (quotedAtMs > nowMs + 5_000) fail("swap quote timestamp is in the future");
  if (nowMs - quotedAtMs > aquarius.quoteTtlMs) {
    fail("swap quote expired", "quote_expired");
  }
  if (quote.route.length === 0 || quote.route.length > aquarius.maximumRouteHops) {
    fail("swap quote violates the configured hop bound");
  }
  for (const hop of quote.route) {
    if (
      !StrKey.isValidContract(hop.poolId) ||
      !StrKey.isValidContract(hop.tokenIn) ||
      !StrKey.isValidContract(hop.tokenOut) ||
      !/^[a-f0-9]{64}$/.test(hop.poolHash)
    ) {
      fail("swap quote route contains invalid identifiers");
    }
  }

  if (quote.leg === "buy-star-usd") {
    const hop = quote.route[0];
    if (
      quote.kind !== "direct" ||
      quote.inputToken !== aquarius.settlementAssetSac ||
      quote.outputToken !== deployment.starUsd.sac ||
      quote.route.length !== 1 ||
      quote.swapChainXdr !== null ||
      !hop ||
      hop.poolId !== aquarius.buyPoolId ||
      hop.poolHash !== aquarius.buyPoolHash ||
      hop.tokenIn !== quote.inputToken ||
      hop.tokenOut !== quote.outputToken
    ) {
      fail("buy quote does not match the pinned direct-pool policy");
    }
    return;
  }

  if (
    quote.leg !== "sell-collateral" ||
    quote.kind !== "chained" ||
    quote.inputToken !== deployment.nativeXlmSac ||
    quote.outputToken !== aquarius.settlementAssetSac
  ) {
    fail("sell quote does not match the configured routed-swap policy");
  }
  const swapChainXdr = quote.swapChainXdr;
  if (!swapChainXdr) {
    throw new SwapPreparationError("sell quote has no swap-chain XDR", "quote_invalid");
  }
  const decoded = parseAquariusSwapChain(
    swapChainXdr,
    quote.route.map((hop) => hop.poolId),
    quote.inputToken,
    quote.outputToken,
  );
  if (
    decoded.length !== quote.route.length ||
    decoded.some((hop, index) => {
      const persisted = quote.route[index];
      return (
        !persisted ||
        persisted.poolId !== hop.poolId ||
        persisted.poolHash !== hop.poolHash ||
        persisted.tokenIn !== hop.tokenIn ||
        persisted.tokenOut !== hop.tokenOut
      );
    })
  ) {
    fail("persisted route does not match its swap-chain XDR");
  }
}

function assertExpectedAuth(
  actual: readonly xdr.SorobanAuthorizationEntry[],
  expected: readonly xdr.SorobanAuthorizationEntry[],
): void {
  if (actual.length === 0) return;
  if (
    actual.length !== expected.length ||
    actual.some((entry, index) => {
      const expectedEntry = expected[index];
      return !expectedEntry || !entry.toXDR().equals(expectedEntry.toXDR());
    })
  ) {
    throw new SwapPreparationError(
      "swap simulation requested authorization outside the constructed scope",
      "authorization_mismatch",
    );
  }
}

export function buildAquariusSwapOperation(
  routerId: string,
  user: string,
  quote: SwapQuote,
): {
  operation: ReturnType<typeof Operation.invokeContractFunction>;
  auth: xdr.SorobanAuthorizationEntry[];
} {
  if (quote.kind === "direct") {
    const hop = quote.route[0];
    if (!hop || quote.route.length !== 1 || quote.swapChainXdr !== null) {
      throw new SwapPreparationError("direct swap quote has an invalid route", "quote_invalid");
    }
    const tokens = sortContractIds([quote.inputToken, quote.outputToken]);
    const args = [
      Address.fromString(user).toScVal(),
      xdr.ScVal.scvVec(tokens.map((token) => Address.fromString(token).toScVal())),
      Address.fromString(quote.inputToken).toScVal(),
      Address.fromString(quote.outputToken).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(hop.poolHash, "hex")),
      u128(quote.amountIn),
      u128(quote.minimumAmountOut),
    ];
    const poolInvocation = authorizedInvocation(
      hop.poolId,
      "swap",
      [
        Address.fromString(user).toScVal(),
        xdr.ScVal.scvU32(tokens.indexOf(quote.inputToken)),
        xdr.ScVal.scvU32(tokens.indexOf(quote.outputToken)),
        u128(quote.amountIn),
        u128(quote.minimumAmountOut),
      ],
      [
        authorizedInvocation(quote.inputToken, "transfer", [
          Address.fromString(user).toScVal(),
          Address.fromString(hop.poolId).toScVal(),
          nativeToScVal(quote.amountIn, { type: "i128" }),
        ]),
      ],
    );
    const auth = [
      sourceAccountEntry(authorizedInvocation(routerId, "swap", args, [poolInvocation])),
    ];
    return {
      operation: Operation.invokeContractFunction({
        contract: routerId,
        function: "swap",
        args,
        auth,
      }),
      auth,
    };
  }
  if (!quote.swapChainXdr) {
    throw new SwapPreparationError("chained swap quote has no swap-chain XDR", "quote_invalid");
  }
  const args = [
    Address.fromString(user).toScVal(),
    xdr.ScVal.fromXDR(quote.swapChainXdr, "base64"),
    Address.fromString(quote.inputToken).toScVal(),
    u128(quote.amountIn),
    u128(quote.minimumAmountOut),
  ];
  const auth = [
    sourceAccountEntry(
      authorizedInvocation(routerId, "swap_chained", args, [
        authorizedInvocation(quote.inputToken, "transfer", [
          Address.fromString(user).toScVal(),
          Address.fromString(routerId).toScVal(),
          nativeToScVal(quote.amountIn, { type: "i128" }),
        ]),
      ]),
    ),
  ];
  return {
    operation: Operation.invokeContractFunction({
      contract: routerId,
      function: "swap_chained",
      args,
      auth,
    }),
    auth,
  };
}

export class StellarAquariusSwapExecutor implements SwapExecutor {
  readonly sourceAccount: string | null;
  readonly #server: rpc.Server;

  constructor(private readonly options: AquariusSwapExecutorOptions) {
    if (
      options.signer &&
      options.sourcePublicKey &&
      options.signer.publicKey !== options.sourcePublicKey
    ) {
      throw new Error("Aquarius source public key does not match its signer");
    }
    this.sourceAccount = options.signer?.publicKey ?? options.sourcePublicKey ?? null;
    this.#server = submitRpcServer(options.submitRpcPool, {
      url: options.deployment.submitRpcUrl,
      allowHttp: new URL(options.deployment.submitRpcUrl).protocol === "http:",
      headers: options.submitHeaders,
      timeoutMs: options.submitRpcTimeoutMs ?? 30_000,
    });
  }

  async getTokenBalance(tokenContract: string): Promise<bigint> {
    if (!this.sourceAccount) throw new Error("swap signer is unavailable");
    const value = await this.#readContract(tokenContract, "balance", [
      Address.fromString(this.options.inventoryAddress ?? this.sourceAccount).toScVal(),
    ]);
    const balance = scValToNative(value) as unknown;
    if (typeof balance !== "bigint") throw new Error("token balance returned a non-i128 value");
    assertNonNegativeI128(balance, "token balance");
    return balance;
  }

  async getNativeBalance(): Promise<bigint> {
    if (!this.sourceAccount) throw new Error("swap signer is unavailable");
    const accountId = Keypair.fromPublicKey(this.sourceAccount).xdrAccountId();
    const ledgerKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const entry = await this.#server.getLedgerEntry(ledgerKey);
    if (entry.val.switch().name !== "account") throw new Error("swap signer is not an account");
    const balance = entry.val.account().balance().toBigInt();
    assertNonNegativeI128(balance, "native signer balance");
    return balance;
  }

  async quoteDirect(request: DirectSwapQuoteRequest): Promise<SwapQuote> {
    this.#assertQuoteRequest(request.amountIn, request.slippageBps);
    const tokens = sortContractIds([request.inputToken, request.outputToken]);
    const [discovered, value] = await Promise.all([
      this.#poolsForPair(tokens),
      this.#readContract(this.options.aquarius.routerId, "estimate_swap", [
        xdr.ScVal.scvVec(tokens.map((token) => Address.fromString(token).toScVal())),
        Address.fromString(request.inputToken).toScVal(),
        Address.fromString(request.outputToken).toScVal(),
        xdr.ScVal.scvBytes(Buffer.from(request.poolHash, "hex")),
        u128(request.amountIn),
      ]),
    ]);
    if (discovered.get(request.poolHash.toLowerCase()) !== request.poolId) {
      throw new SwapPreparationError(
        "configured direct pool hash does not resolve to the configured pool",
        "compatibility_mismatch",
      );
    }
    const amountOut = scValToNative(value) as unknown;
    if (typeof amountOut !== "bigint" || amountOut <= 0n) {
      throw new SwapPreparationError("Aquarius direct quote returned no output", "quote_invalid");
    }
    try {
      assertNonNegativeI128(amountOut, "Aquarius direct quote output");
    } catch {
      throw new SwapPreparationError(
        "Aquarius direct quote output exceeds token amount bounds",
        "quote_invalid",
      );
    }
    const minimumAmountOut = (amountOut * (10_000n - request.slippageBps)) / 10_000n;
    if (minimumAmountOut <= 0n) {
      throw new SwapPreparationError(
        "Aquarius direct quote minimum output rounded to zero",
        "quote_invalid",
      );
    }
    return {
      leg: request.leg,
      kind: "direct",
      inputToken: request.inputToken,
      outputToken: request.outputToken,
      amountIn: request.amountIn,
      quotedAmountOut: amountOut,
      minimumAmountOut,
      route: [
        {
          poolId: request.poolId,
          poolHash: request.poolHash.toLowerCase(),
          tokenIn: request.inputToken,
          tokenOut: request.outputToken,
        },
      ],
      swapChainXdr: null,
      quotedAt: new Date().toISOString(),
    };
  }

  async quoteChained(request: ChainedSwapQuoteRequest): Promise<SwapQuote> {
    this.#assertQuoteRequest(request.amountIn, request.slippageBps);
    let response: Response;
    try {
      response = await fetch(`${this.options.aquarius.apiUrl}/find-path/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token_in_address: request.inputToken,
          token_out_address: request.outputToken,
          amount: request.amountIn.toString(),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(this.options.aquarius.quoteTtlMs),
      });
    } catch {
      throw new SwapPreparationError("Aquarius find-path request failed", "quote_invalid");
    }
    if (!response.ok) {
      throw new SwapPreparationError(
        `Aquarius find-path request failed with HTTP ${response.status}`,
        "quote_invalid",
      );
    }
    const maximumResponseBytes = 256 * 1_024;
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maximumResponseBytes) {
      throw new SwapPreparationError("Aquarius find-path response is too large", "quote_invalid");
    }
    const responseText = await readResponseTextLimited(response, maximumResponseBytes);
    let body: FindPathResponse;
    try {
      body = JSON.parse(responseText) as FindPathResponse;
    } catch {
      throw new SwapPreparationError("Aquarius returned invalid JSON", "quote_invalid");
    }
    if (
      body.success !== true ||
      !Array.isArray(body.pools) ||
      typeof body.swap_chain_xdr !== "string" ||
      body.swap_chain_xdr.length > 65_536
    ) {
      throw new SwapPreparationError("Aquarius returned no valid route", "quote_invalid");
    }
    const poolIds = body.pools.filter((pool): pool is string => typeof pool === "string");
    if (
      poolIds.length === 0 ||
      poolIds.length !== body.pools.length ||
      poolIds.length > this.options.aquarius.maximumRouteHops
    ) {
      throw new SwapPreparationError(
        "Aquarius route exceeds the configured hop bound",
        "quote_invalid",
      );
    }
    const amountOut = parseAquariusAmount(body.amount);
    const minimumAmountOut = (amountOut * (10_000n - request.slippageBps)) / 10_000n;
    if (amountOut <= 0n || minimumAmountOut <= 0n) {
      throw new SwapPreparationError("Aquarius routed quote returned no output", "quote_invalid");
    }
    const route = parseAquariusSwapChain(
      body.swap_chain_xdr,
      poolIds,
      request.inputToken,
      request.outputToken,
    );
    return {
      leg: request.leg,
      kind: "chained",
      inputToken: request.inputToken,
      outputToken: request.outputToken,
      amountIn: request.amountIn,
      quotedAmountOut: amountOut,
      minimumAmountOut,
      route,
      swapChainXdr: body.swap_chain_xdr,
      quotedAt: new Date().toISOString(),
    };
  }

  async verifyCompatibility(quote: SwapQuote): Promise<void> {
    assertAquariusQuoteShape(quote, this.options.deployment, this.options.aquarius);
    if (quote.route.length === 0 || quote.route.length > this.options.aquarius.maximumRouteHops) {
      throw new SwapPreparationError(
        "swap route violates the configured hop bound",
        "compatibility_mismatch",
      );
    }
    for (const hop of quote.route) {
      const allowed =
        quote.kind === "direct"
          ? hop.poolId === this.options.aquarius.buyPoolId &&
            hop.poolHash === this.options.aquarius.buyPoolHash
          : this.options.aquarius.sellPoolAllowlist.includes(hop.poolId);
      if (!allowed) {
        throw new SwapPreparationError(
          `Aquarius pool ${hop.poolId} is not approved`,
          "compatibility_mismatch",
        );
      }
    }
    // These are independent, read-only checks. Do not cache approval across quotes.
    await Promise.all([
      this.#server.getContractWasmByContractId(this.options.aquarius.routerId).then((wasm) => {
        if (
          createHash("sha256").update(wasm).digest("hex") !== this.options.aquarius.routerWasmSha256
        )
          throw new SwapPreparationError(
            "Aquarius router Wasm hash is not approved",
            "compatibility_mismatch",
          );
      }),
      ...quote.route.map(async (hop) => {
        const [discovered, wasm] = await Promise.all([
          this.#poolsForPair(sortContractIds([hop.tokenIn, hop.tokenOut])),
          this.#server.getContractWasmByContractId(hop.poolId),
        ]);
        if (discovered.get(hop.poolHash) !== hop.poolId) {
          throw new SwapPreparationError(
            "Aquarius route pool hash does not match on-chain routing",
            "compatibility_mismatch",
          );
        }
        const wasmHash = createHash("sha256").update(wasm).digest("hex");
        if (!this.options.aquarius.poolWasmSha256Allowlist.includes(wasmHash)) {
          throw new SwapPreparationError(
            `Aquarius pool ${hop.poolId} Wasm hash is not approved`,
            "compatibility_mismatch",
          );
        }
      }),
    ]);
    assertAquariusQuoteShape(quote, this.options.deployment, this.options.aquarius);
  }

  async prepare(quote: SwapQuote): Promise<PreparedSwap> {
    if (!this.sourceAccount || !this.options.signer) throw new Error("swap signer is unavailable");
    assertAquariusQuoteShape(quote, this.options.deployment, this.options.aquarius);
    await this.verifyCompatibility(quote);
    assertAquariusQuoteShape(quote, this.options.deployment, this.options.aquarius);
    const [account, feeStats] = await Promise.all([
      this.#server.getAccount(this.sourceAccount),
      this.options.feePolicy.percentile ? this.#server.getFeeStats() : Promise.resolve(null),
    ]);
    // Sampled after the prerequisite reads, as late as before the single-observation change: the
    // deadline is this close time plus the timeout, so time spent on slower reads must not shorten it.
    const latestLedger = await this.#server.getLatestLedger();
    const percentile = this.options.feePolicy.percentile;
    const networkFee =
      feeStats && percentile ? BigInt(feeStats.sorobanInclusionFee[percentile]) : null;
    const inclusionFee = chooseInclusionFee(this.options.feePolicy, networkFee);
    const maximumTime =
      ledgerCloseTime(latestLedger) + BigInt(this.options.transactionTimeoutSeconds);
    const built = this.#buildOperation(quote);
    const baseTransaction = new TransactionBuilder(account, {
      fee: inclusionFee.toString(),
      networkPassphrase: this.options.deployment.networkPassphrase,
    })
      .addOperation(built.operation)
      .setTimebounds(0, Number(maximumTime))
      .build();
    const simulation = await this.#server.simulateTransaction(baseTransaction);
    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new SwapPreparationError(
        "swap simulation requires state restoration",
        "state_restoration_required",
      );
    }
    if (rpc.Api.isSimulationError(simulation)) {
      throw new SwapPreparationError(
        `swap simulation rejected: ${simulation.error}`,
        "simulation_rejected",
      );
    }
    if (!simulation.result) {
      throw new SwapPreparationError("swap simulation returned no result", "simulation_rejected");
    }
    assertExpectedAuth(simulation.result.auth, built.auth);
    const projectedAmountOut = scValToNative(simulation.result.retval) as unknown;
    if (typeof projectedAmountOut !== "bigint" || projectedAmountOut < quote.minimumAmountOut) {
      throw new SwapPreparationError(
        "swap simulation output is below the persisted minimum",
        "simulation_rejected",
      );
    }
    const simulationWithAuth: rpc.Api.SimulateTransactionSuccessResponse = {
      ...simulation,
      result: { ...simulation.result, auth: [...built.auth] },
    };
    const assembled = rpc.assembleTransaction(baseTransaction, simulationWithAuth).build();
    const totalFee = BigInt(assembled.fee);
    try {
      assertFeeCap(totalFee, this.options.feePolicy.maximumTransactionFee);
    } catch (error) {
      if (error instanceof FeeCapExceededError) {
        throw new SwapPreparationError(error.message, "fee_cap_exceeded");
      }
      throw error;
    }
    return {
      quote,
      simulationLedger: BigInt(simulation.latestLedger),
      simulationResultJson: safeJson({
        status: "success",
        projectedAmountOut,
        route: quote.route,
        latestLedger: simulation.latestLedger,
        stateChanges: simulation.stateChanges?.length ?? 0,
      }),
      projectedAmountOut,
      sourceSequence: BigInt(baseTransaction.sequence),
      minTime: 0n,
      maxTime: maximumTime,
      inclusionFee,
      resourceFee: BigInt(simulation.minResourceFee),
      totalFee,
      internal: {
        baseTransaction,
        simulation,
        expectedAuth: built.auth,
      } satisfies PreparedInternal,
    };
  }

  async sign(prepared: PreparedSwap): Promise<SignedSwap> {
    const signer = this.options.signer;
    if (!signer || signer.publicKey !== this.sourceAccount)
      throw new Error("swap signer is unavailable");
    const internal = prepared.internal as Partial<PreparedInternal>;
    if (
      !(internal.baseTransaction instanceof Transaction) ||
      !internal.simulation?.result ||
      !internal.expectedAuth
    ) {
      throw new Error("prepared swap payload is invalid");
    }
    const rebuilt = this.#buildOperation(prepared.quote);
    if (
      rebuilt.auth.length !== internal.expectedAuth.length ||
      rebuilt.auth.some((entry, index) => {
        const expectedEntry = internal.expectedAuth?.[index];
        return !expectedEntry || !entry.toXDR().equals(expectedEntry.toXDR());
      })
    ) {
      throw new SwapPreparationError(
        "prepared swap authorization changed before signing",
        "authorization_mismatch",
      );
    }
    const signedSimulation: rpc.Api.SimulateTransactionSuccessResponse = {
      ...internal.simulation,
      result: { ...internal.simulation.result, auth: [...internal.expectedAuth] },
    };
    const transaction = rpc.assembleTransaction(internal.baseTransaction, signedSimulation).build();
    assertFeeCap(BigInt(transaction.fee), this.options.feePolicy.maximumTransactionFee);
    const signingIntent = transactionSigningIntent(
      transaction,
      prepared.quote.leg === "buy-star-usd" ? "aquarius-buy-star-usd" : "aquarius-sell-collateral",
      {
        sourceAccount: signer.publicKey,
        sourceSequence: prepared.sourceSequence.toString(),
        feeStroops: prepared.totalFee.toString(),
        minTime: prepared.minTime.toString(),
        maxTime: prepared.maxTime.toString(),
      },
    );
    if (this.options.resolutionRpcPool) {
      await assertResolutionRpcReady(
        this.options.resolutionRpcPool,
        this.options.resolutionRpcQuorum ?? 1,
      );
    }
    await signer.assertReady();
    const transactionHash = Buffer.from(signingIntent.transactionHash, "hex");
    const signature = await signDigestVerified(signer, transactionHash, signingIntent);
    transaction.addSignature(signer.publicKey, signature.toString("base64"));
    return {
      envelopeXdr: transaction.toXDR(),
      transactionHash: transactionHash.toString("hex"),
    };
  }

  async submit(envelopeXdr: string, expectedTransactionHash: string): Promise<SwapSubmission> {
    const transaction = decodePersistedTransaction(
      envelopeXdr,
      this.options.deployment.networkPassphrase,
      expectedTransactionHash,
      (message) => new SwapEnvelopeIntegrityError(message),
    );
    return submitTransaction(this.#server, transaction);
  }

  async resolveOnce(attempt: SwapResolutionInput): Promise<SwapResolution> {
    return resolveTransaction<SwapResolution>(attempt, {
      server: this.#server,
      ...(this.options.resolutionRpcPool ? { pool: this.options.resolutionRpcPool } : {}),
      quorum: this.options.resolutionRpcQuorum ?? 1,

      confirmed: (transaction) => ({
        status: "confirmed",
        ledger: BigInt(transaction.ledger),
        actualFeeStroops: transaction.resultXdr.feeCharged().toBigInt(),
        amountOut:
          transaction.returnValue && typeof scValToNative(transaction.returnValue) === "bigint"
            ? (scValToNative(transaction.returnValue) as bigint)
            : null,
      }),
      failed: (transaction) => ({
        status: "failed",
        ledger: BigInt(transaction.ledger),
        actualFeeStroops: transaction.resultXdr.feeCharged().toBigInt(),
        error: `swap transaction failed on chain (${transaction.resultXdr.result().switch().name})`,
      }),
    });
  }

  #assertQuoteRequest(amountIn: bigint, slippageBps: bigint): void {
    assertNonNegativeI128(amountIn, "swap amount");
    if (amountIn === 0n) throw new RangeError("swap amount must be positive");
    if (slippageBps < 0n || slippageBps > 2_000n) {
      throw new RangeError("swap slippage must be between 0 and 2000 bps");
    }
  }

  async #readContract(
    contractId: string,
    functionName: string,
    args: xdr.ScVal[],
  ): Promise<xdr.ScVal> {
    const source = this.sourceAccount;
    if (!source) throw new Error("no source account is available for contract reads");
    const account = await this.#server.getAccount(source);
    const transaction = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: this.options.deployment.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(functionName, ...args))
      .setTimeout(0)
      .build();
    const simulation = await this.#server.simulateTransaction(transaction);
    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new SwapPreparationError(
        `${functionName} read requires state restoration`,
        "state_restoration_required",
      );
    }
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      const reason = rpc.Api.isSimulationError(simulation) ? simulation.error : "missing result";
      throw new SwapPreparationError(
        `${functionName} read failed: ${reason}`,
        "simulation_rejected",
      );
    }
    return simulation.result.retval;
  }

  async #poolsForPair(tokens: readonly string[]): Promise<Map<string, string>> {
    const value = await this.#readContract(this.options.aquarius.routerId, "get_pools", [
      xdr.ScVal.scvVec(tokens.map((token) => Address.fromString(token).toScVal())),
    ]);
    return poolMap(value);
  }

  #buildOperation(quote: SwapQuote): {
    operation: ReturnType<typeof Operation.invokeContractFunction>;
    auth: xdr.SorobanAuthorizationEntry[];
  } {
    if (!this.sourceAccount) throw new Error("swap signer is unavailable");
    return buildAquariusSwapOperation(this.options.aquarius.routerId, this.sourceAccount, quote);
  }
}
