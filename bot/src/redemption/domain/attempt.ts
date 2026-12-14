import { defineStateMachine } from "../../shared/domain/state-machine.js";
import type { RedemptionResult } from "../ports/redemption-executor.js";

export const REDEMPTION_ATTEMPT_STATES = [
  "Created",
  "Simulating",
  "SimulationRejected",
  "PolicyRejected",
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

export type RedemptionAttemptState = (typeof REDEMPTION_ATTEMPT_STATES)[number];

const TERMINAL: readonly RedemptionAttemptState[] = [
  "SimulationRejected",
  "PolicyRejected",
  "Confirmed",
  "Failed",
  "ExpiredUnobserved",
  "Abandoned",
];

const ALLOWED: Record<RedemptionAttemptState, readonly RedemptionAttemptState[]> = {
  Created: ["Simulating", "Abandoned"],
  Simulating: ["Simulated", "SimulationRejected", "Abandoned"],
  SimulationRejected: [],
  PolicyRejected: [],
  Simulated: ["Signed", "SimulationRejected", "PolicyRejected", "Abandoned"],
  Signed: ["SendStarted", "Confirmed", "Failed", "ExpiredUnobserved"],
  SendStarted: ["Submitted", "Confirmed", "Failed", "Ambiguous", "ExpiredUnobserved"],
  Submitted: ["Confirmed", "Failed", "Ambiguous", "ExpiredUnobserved"],
  Confirmed: [],
  Failed: [],
  Ambiguous: ["Confirmed", "Failed", "ExpiredUnobserved", "Ambiguous"],
  ExpiredUnobserved: [],
  Abandoned: [],
};

export type RedemptionAttempt = {
  id: string;
  networkFingerprint: string;
  sourceAccount: string;
  amount: bigint;
  maximumFee: bigint;
  state: RedemptionAttemptState;
  preflightJson: string;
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
  result: RedemptionResult | null;
  confirmedLedger: bigint | null;
  errorClassification: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type RedemptionAttemptPatch = Partial<
  Pick<
    RedemptionAttempt,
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
    | "result"
    | "confirmedLedger"
    | "errorClassification"
    | "errorMessage"
  >
>;

const stateMachine = defineStateMachine<RedemptionAttemptState>(
  ALLOWED,
  TERMINAL,
  "redemption attempt",
);
export const isTerminalRedemptionState = stateMachine.isTerminal;
export const assertRedemptionTransition = stateMachine.assertTransition;
