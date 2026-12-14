export const TTL_RENEWAL_CHECKPOINTS = [
  "ttl-created",
  "ttl-simulating",
  "ttl-simulated",
  "ttl-signed",
  "ttl-send-started",
  "ttl-network-accepted",
  "ttl-submitted",
  "ttl-confirmed",
] as const;

export type TtlRenewalCheckpoint = (typeof TTL_RENEWAL_CHECKPOINTS)[number];

export function isTtlRenewalCheckpoint(value: string): value is TtlRenewalCheckpoint {
  return (TTL_RENEWAL_CHECKPOINTS as readonly string[]).includes(value);
}

export class SimulatedTtlProcessCrash extends Error {
  constructor(readonly checkpoint: TtlRenewalCheckpoint) {
    super(`simulated process crash after ${checkpoint}`);
    this.name = "SimulatedTtlProcessCrash";
  }
}
