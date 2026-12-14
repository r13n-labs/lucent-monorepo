export type SwapLeg = "buy-star-usd" | "sell-collateral";

export type SwapRouteHop = {
  poolId: string;
  poolHash: string;
  tokenIn: string;
  tokenOut: string;
};

export type SwapQuote = {
  leg: SwapLeg;
  kind: "direct" | "chained";
  inputToken: string;
  outputToken: string;
  amountIn: bigint;
  quotedAmountOut: bigint;
  minimumAmountOut: bigint;
  route: readonly SwapRouteHop[];
  swapChainXdr: string | null;
  quotedAt: string;
};

export type DirectSwapQuoteRequest = {
  leg: "buy-star-usd";
  inputToken: string;
  outputToken: string;
  amountIn: bigint;
  slippageBps: bigint;
  poolId: string;
  poolHash: string;
};

export type ChainedSwapQuoteRequest = {
  leg: "sell-collateral";
  inputToken: string;
  outputToken: string;
  amountIn: bigint;
  slippageBps: bigint;
};

export type PreparedSwap = {
  quote: SwapQuote;
  simulationLedger: bigint;
  simulationResultJson: string;
  projectedAmountOut: bigint;
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  inclusionFee: bigint;
  resourceFee: bigint;
  totalFee: bigint;
  internal: unknown;
};

export type SignedSwap = {
  envelopeXdr: string;
  transactionHash: string;
};

export type SwapSubmission = {
  status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
  hash: string;
  latestLedger: bigint;
  responseJson: string;
};

export type SwapResolutionInput = {
  state: string;
  transactionHash: string | null;
  sourceAccount: string;
  sourceSequence: bigint | null;
  maxTime: bigint | null;
};

export type SwapResolution =
  | { status: "pending" }
  | {
      status: "confirmed";
      ledger: bigint;
      amountOut: bigint | null;
      actualFeeStroops?: bigint;
    }
  | { status: "failed"; ledger: bigint; error: string; actualFeeStroops?: bigint }
  | { status: "expired-unobserved" }
  | { status: "ambiguous"; reason: string };

export interface SwapExecutor {
  readonly sourceAccount: string | null;
  getNativeBalance(): Promise<bigint>;
  getTokenBalance(tokenContract: string): Promise<bigint>;
  quoteDirect(request: DirectSwapQuoteRequest): Promise<SwapQuote>;
  quoteChained(request: ChainedSwapQuoteRequest): Promise<SwapQuote>;
  verifyCompatibility(quote: SwapQuote): Promise<void>;
  prepare(quote: SwapQuote): Promise<PreparedSwap>;
  sign(prepared: PreparedSwap): Promise<SignedSwap>;
  submit(envelopeXdr: string, expectedTransactionHash: string): Promise<SwapSubmission>;
  resolveOnce(attempt: SwapResolutionInput): Promise<SwapResolution>;
}

export class SwapPreparationError extends Error {
  constructor(
    message: string,
    readonly classification:
      | "quote_invalid"
      | "quote_expired"
      | "simulation_rejected"
      | "state_restoration_required"
      | "fee_cap_exceeded"
      | "authorization_mismatch"
      | "compatibility_mismatch",
  ) {
    super(message);
    this.name = "SwapPreparationError";
  }
}

export class SwapEnvelopeIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SwapEnvelopeIntegrityError";
  }
}
