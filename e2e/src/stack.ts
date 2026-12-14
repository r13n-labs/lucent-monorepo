import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export type StackPin = {
  reviewed_at: string;
  quickstart: {
    image: string;
    tag: string;
    index_digest: string;
    platforms: Record<string, string>;
  };
  stellar_cli: string;
  node: string;
  stellar_sdk: string;
  smoke_limits: string;
  assurance_limits: string;
  debug_limits: string;
  network_passphrase: string;
};

export function stackPinPath(): string {
  return resolve(HERE, "../stack.json");
}

export function loadStackPin(): StackPin {
  return JSON.parse(readFileSync(stackPinPath(), "utf8")) as StackPin;
}

export function assuranceLimitsProfile(): string {
  return loadStackPin().assurance_limits;
}
