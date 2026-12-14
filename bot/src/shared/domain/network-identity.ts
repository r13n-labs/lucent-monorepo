import { createHash } from "node:crypto";

import type { NormalizedDeployment } from "../config/deployment-types.js";

export function networkFingerprint(passphrase: string): string {
  return createHash("sha256").update(passphrase).digest("hex");
}

export function redemptionNetworkFingerprint(deployment: NormalizedDeployment): string {
  return networkFingerprint(
    `${deployment.networkPassphrase}:${deployment.collateralRegistry}:${deployment.manifestFingerprint}`,
  );
}

export function ttlDeploymentFingerprint(deployment: NormalizedDeployment): string {
  return networkFingerprint(
    `${deployment.networkPassphrase}:${deployment.manifestFingerprint}:ttl-v1`,
  );
}
