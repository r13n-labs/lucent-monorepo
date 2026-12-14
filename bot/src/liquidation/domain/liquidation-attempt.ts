import { defineStateMachine } from "../../shared/domain/state-machine.js";
export const LIQUIDATION_ATTEMPT_STATES = [
  "Queued",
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

export type LiquidationAttemptState = (typeof LIQUIDATION_ATTEMPT_STATES)[number];

export const ACTIVE_ATTEMPT_STATES: readonly LiquidationAttemptState[] = [
  "Queued",
  "Simulating",
  "Simulated",
  "Signed",
  "SendStarted",
  "Submitted",
  "Ambiguous",
];

export const TERMINAL_ATTEMPT_STATES: readonly LiquidationAttemptState[] = [
  "SimulationRejected",
  "Confirmed",
  "Failed",
  "ExpiredUnobserved",
  "Abandoned",
];

const ALLOWED_TRANSITIONS: Record<LiquidationAttemptState, readonly LiquidationAttemptState[]> = {
  Queued: ["Simulating", "Abandoned"],
  Simulating: ["Simulated", "SimulationRejected", "Abandoned"],
  SimulationRejected: [],
  Simulated: ["Signed", "SimulationRejected", "Abandoned"],
  Signed: ["SendStarted", "ExpiredUnobserved"],
  SendStarted: ["Submitted", "Confirmed", "Failed", "Ambiguous"],
  Submitted: ["Confirmed", "Failed", "Ambiguous"],
  Confirmed: [],
  Failed: [],
  Ambiguous: ["Confirmed", "Failed", "ExpiredUnobserved", "Ambiguous"],
  ExpiredUnobserved: [],
  Abandoned: [],
};

export type LiquidationAttempt = {
  id: string;
  networkFingerprint: string;
  branchId: string;
  sourceAccount: string;
  troveIds: number[];
  state: LiquidationAttemptState;
  simulationLedger: bigint | null;
  simulationResultJson: string | null;
  signedEnvelopeXdr: string | null;
  transactionHash: string | null;
  sourceSequence: bigint | null;
  minTime: bigint | null;
  maxTime: bigint | null;
  inclusionFee: bigint | null;
  resourceFee: bigint | null;
  totalFee: bigint | null;
  sendStartedAt: string | null;
  submissionStatus: string | null;
  submissionResponseJson: string | null;
  errorClassification: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type LiquidationAttemptPatch = Partial<
  Pick<
    LiquidationAttempt,
    | "simulationLedger"
    | "simulationResultJson"
    | "signedEnvelopeXdr"
    | "transactionHash"
    | "sourceSequence"
    | "minTime"
    | "maxTime"
    | "inclusionFee"
    | "resourceFee"
    | "totalFee"
    | "sendStartedAt"
    | "submissionStatus"
    | "submissionResponseJson"
    | "errorClassification"
    | "errorMessage"
  >
>;

export function isActiveAttemptState(state: LiquidationAttemptState): boolean {
  return ACTIVE_ATTEMPT_STATES.includes(state);
}

const stateMachine = defineStateMachine<LiquidationAttemptState>(
  ALLOWED_TRANSITIONS,
  TERMINAL_ATTEMPT_STATES,
  "liquidation attempt",
);
export const isTerminalAttemptState = stateMachine.isTerminal;
export const assertAttemptTransition = stateMachine.assertTransition;
