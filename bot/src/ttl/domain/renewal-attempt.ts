import { defineStateMachine } from "../../shared/domain/state-machine.js";
export const TTL_RENEWAL_ATTEMPT_STATES = [
  "Created",
  "Simulating",
  "SimulationRejected",
  "Simulated",
  "Signed",
  "SendStarted",
  "Submitted",
  "Confirmed",
  "PostconditionFailed",
  "Failed",
  "Ambiguous",
  "ExpiredUnobserved",
  "Abandoned",
] as const;

export type TtlRenewalAttemptState = (typeof TTL_RENEWAL_ATTEMPT_STATES)[number];

const TERMINAL: readonly TtlRenewalAttemptState[] = [
  "SimulationRejected",
  "Confirmed",
  "PostconditionFailed",
  "Failed",
  "ExpiredUnobserved",
  "Abandoned",
];

const ALLOWED: Record<TtlRenewalAttemptState, readonly TtlRenewalAttemptState[]> = {
  Created: ["Simulating", "Abandoned"],
  Simulating: ["Simulated", "SimulationRejected", "Abandoned"],
  SimulationRejected: [],
  Simulated: ["Signed", "SimulationRejected", "Failed", "Abandoned"],
  Signed: ["SendStarted", "Confirmed", "PostconditionFailed", "Failed", "ExpiredUnobserved"],
  SendStarted: [
    "Submitted",
    "Confirmed",
    "PostconditionFailed",
    "Failed",
    "Ambiguous",
    "ExpiredUnobserved",
  ],
  Submitted: ["Confirmed", "PostconditionFailed", "Failed", "Ambiguous", "ExpiredUnobserved"],
  Confirmed: [],
  PostconditionFailed: [],
  Failed: [],
  Ambiguous: ["Confirmed", "PostconditionFailed", "Failed", "Ambiguous", "ExpiredUnobserved"],
  ExpiredUnobserved: [],
  Abandoned: [],
};

export type TtlRenewalAttempt = {
  id: string;
  networkFingerprint: string;
  sourceAccount: string;
  planFingerprint: string;
  targetIds: string[];
  ledgerKeys: string[];
  extendTo: number;
  state: TtlRenewalAttemptState;
  preflightJson: string;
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
  actualFeeStroops: bigint | null;
  sendStartedAt: string | null;
  submissionStatus: string | null;
  submissionResponseJson: string | null;
  confirmedLedger: bigint | null;
  postconditionJson: string | null;
  errorClassification: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type TtlRenewalAttemptPatch = Partial<
  Pick<
    TtlRenewalAttempt,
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
    | "actualFeeStroops"
    | "sendStartedAt"
    | "submissionStatus"
    | "submissionResponseJson"
    | "confirmedLedger"
    | "postconditionJson"
    | "errorClassification"
    | "errorMessage"
  >
>;

const stateMachine = defineStateMachine<TtlRenewalAttemptState>(
  ALLOWED,
  TERMINAL,
  "TTL renewal attempt",
);
export const isTerminalTtlRenewalState = stateMachine.isTerminal;
export const assertTtlRenewalTransition = stateMachine.assertTransition;
