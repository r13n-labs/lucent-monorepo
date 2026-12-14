export type DurableExecutionCheckpoint =
  | "redemption-created"
  | "redemption-simulating"
  | "redemption-simulated"
  | "redemption-signed"
  | "redemption-send-started"
  | "redemption-network-accepted"
  | "redemption-submitted"
  | "redemption-confirmed"
  | "swap-created"
  | "swap-simulating"
  | "swap-simulated"
  | "swap-signed"
  | "swap-send-started"
  | "swap-network-accepted"
  | "swap-submitted"
  | "swap-confirmed"
  | "cycle-buying"
  | "cycle-bought"
  | "cycle-redeeming"
  | "cycle-redeemed"
  | "cycle-selling"
  | "cycle-confirmed";

export type DurableExecutionHooks = {
  afterDurableCheckpoint?(checkpoint: DurableExecutionCheckpoint): Promise<void> | void;
};

export class SimulatedProcessCrash extends Error {
  constructor(readonly checkpoint: DurableExecutionCheckpoint) {
    super(`simulated process crash after ${checkpoint}`);
    this.name = "SimulatedProcessCrash";
  }
}
