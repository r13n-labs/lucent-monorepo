import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import type { NetworkConfig } from "./network.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEYS_DIR = resolve(HERE, "../.local/keys");
const STELLAR = process.env.STELLAR_BIN ?? "stellar";

export type Role =
  | "admin"
  | "issuer"
  | "treasury"
  | "borrower_a"
  | "borrower_b"
  | "borrower_c";

export function loadOrCreateKeypair(role: Role): Keypair {
  mkdirSync(KEYS_DIR, { recursive: true });
  const path = resolve(KEYS_DIR, `${role}.secret`);
  if (existsSync(path)) {
    const secret = readFileSync(path, "utf8").trim();
    return Keypair.fromSecret(secret);
  }
  const kp = Keypair.random();
  writeFileSync(path, `${kp.secret()}\n`, { mode: 0o600 });
  writeFileSync(
    resolve(KEYS_DIR, `${role}.public`),
    `${kp.publicKey()}\n`,
    { mode: 0o600 },
  );
  return kp;
}

/**
 * Ensure a Stellar CLI identity `e2e-<role>` exists and matches the keyfile.
 * Needed so CLI mutations (open/adjust/liquidate) sign as the journey actor.
 */
export function ensureCliIdentity(role: Role): string {
  mkdirSync(KEYS_DIR, { recursive: true });
  const identity = `e2e-${role}`;
  const secretFile = resolve(KEYS_DIR, `${role}.secret`);
  const kp = loadOrCreateKeypair(role);
  const env = {
    ...process.env,
    PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH ?? ""}`,
  };

  let listed = "";
  try {
    listed = execFileSync(STELLAR, ["keys", "ls"], {
      encoding: "utf8",
      env,
    });
  } catch {
    listed = "";
  }
  const present = listed
    .split("\n")
    .map((l) => l.trim())
    .includes(identity);

  if (!present) {
    writeFileSync(secretFile, `${kp.secret()}\n`, { mode: 0o600 });
    execFileSync(
      STELLAR,
      ["keys", "add", identity, "--secret-key", "--overwrite"],
      {
        encoding: "utf8",
        env,
        input: `${kp.secret()}\n`,
      },
    );
  } else {
    const existing = execFileSync(STELLAR, ["keys", "public-key", identity], {
      encoding: "utf8",
      env,
    }).trim();
    if (existing !== kp.publicKey()) {
      execFileSync(
        STELLAR,
        ["keys", "add", identity, "--secret-key", "--overwrite"],
        {
          encoding: "utf8",
          env,
          input: `${kp.secret()}\n`,
        },
      );
    }
  }
  return identity;
}

export async function fundAccount(
  network: NetworkConfig,
  publicKey: string,
): Promise<void> {
  const url = `${network.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`;
  const res = await fetch(url);
  if (!res.ok) {
    // Friendbot returns 400 if already funded; treat as success when account exists.
    const body = await res.text();
    if (res.status === 400 && /already|exists|op_already/i.test(body)) {
      return;
    }
    // Horizon create-account alternative for already-existing accounts.
    const check = await fetch(`${network.horizonUrl}/accounts/${publicKey}`);
    if (check.ok) {
      return;
    }
    throw new Error(`friendbot failed for ${publicKey}: ${res.status} ${body}`);
  }
}

export async function ensureFunded(
  network: NetworkConfig,
  kp: Keypair,
): Promise<void> {
  const check = await fetch(`${network.horizonUrl}/accounts/${kp.publicKey()}`);
  if (check.ok) {
    return;
  }
  await fundAccount(network, kp.publicKey());
}

/**
 * Best-effort Friendbot top-up for an existing account.
 * Local Quickstart often allows re-funding; public Friendbot may no-op.
 * Used so long-lived local deployments do not starve of native XLM.
 */
export async function topUpFromFriendbot(
  network: NetworkConfig,
  publicKey: string,
): Promise<void> {
  try {
    await fundAccount(network, publicKey);
  } catch (err) {
    // Friendbot may refuse re-funding or rate-limit; keep a diagnostic so
    // XLM starvation is visible when top-up was the intended fix.
    const msg = err instanceof Error ? err.message : String(err);
    console.debug(
      `[e2e] Friendbot top-up skipped/failed for ${publicKey}: ${msg}`,
    );
  }
}
