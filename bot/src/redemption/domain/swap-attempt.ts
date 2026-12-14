import { defineStateMachine } from "../../shared/domain/state-machine.js";
import type { SwapLeg, SwapQuote } from "../ports/swap-executor.js";

export const SWAP_ATTEMPT_STATES = [
  "Created",
  "Simulating",
  "SimulationRejected",
  "Simulated",
  "Signed",
  "SendStarted",
  "Submitted",
  "Confirmed",
  "Failed",
  "Ambiguous",
  "ExpiredUnobserved",
  "Abandoned",
] as const;

export type SwapAttemptState = (typeof SWAP_ATTEMPT_STATES)[number];

const TERMINAL: readonly SwapAttemptState[] = [
  "SimulationRejected",
  "Confirmed",
  "Failed",
  "ExpiredUnobserved",
  "Abandoned",
];

const ALLOWED: Record<SwapAttemptState, readonly SwapAttemptState[]> = {
  Created: ["Simulating", "Abandoned"],
  Simulating: ["Simulated", "SimulationRejected", "Abandoned"],
  SimulationRejected: [],
  Simulated: ["Signed", "SimulationRejected", "Abandoned"],
  Signed: ["SendStarted", "Confirmed", "Failed", "ExpiredUnobserved"],
  SendStarted: ["Submitted", "Confirmed", "Failed", "Ambiguous", "ExpiredUnobserved"],
  Submitted: ["Confirmed", "Failed", "Ambiguous", "ExpiredUnobserved"],
  Confirmed: [],
  Failed: [],
  Ambiguous: ["Confirmed", "Failed", "ExpiredUnobserved", "Ambiguous"],
  ExpiredUnobserved: [],
  Abandoned: [],
};

export type SwapAttempt = {
  id: string;
  cycleId: string;
  networkFingerprint: string;
  sourceAccount: string;
  leg: SwapLeg;
  state: SwapAttemptState;
  quote: SwapQuote;
  simulationLedger: bigint | null;
  simulationResultJson: string | null;
  signedEnvelopeXdr: string | null;
  transactionHash: string | null;
  sourceSequence: bigint | null;
  maxTime: bigint | null;
  totalFee: bigint | null;
  actualFeeStroops: bigint | null;
  sendStartedAt: string | null;
  submissionStatus: string | null;
  submissionResponseJson: string | null;
  amountOut: bigint | null;
  confirmedLedger: bigint | null;
  errorClassification: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type SwapAttemptPatch = Partial<
  Pick<
    SwapAttempt,
    | "simulationLedger"
    | "simulationResultJson"
    | "signedEnvelopeXdr"
    | "transactionHash"
    | "sourceSequence"
    | "maxTime"
    | "totalFee"
    | "actualFeeStroops"
    | "sendStartedAt"
    | "submissionStatus"
    | "submissionResponseJson"
    | "amountOut"
    | "confirmedLedger"
    | "errorClassification"
    | "errorMessage"
  >
>;

const stateMachine = defineStateMachine<SwapAttemptState>(ALLOWED, TERMINAL, "swap attempt");
export const isTerminalSwapState = stateMachine.isTerminal;
export const assertSwapTransition = stateMachine.assertTransition;
