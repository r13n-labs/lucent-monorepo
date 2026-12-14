import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { BOOTSTRAP_COMMAND, sanitizeLocalDeployment } from "./sanitize.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, "../test/fixtures/deployment-with-secrets.json");

function loadFixture(): unknown {
  return JSON.parse(readFileSync(fixturePath, "utf8")) as unknown;
}

describe("sanitizeLocalDeployment", () => {
  it("copies only allowlisted public fields and drops accounts and secrets", () => {
    const raw = loadFixture() as Record<string, unknown>;
    const sanitized = sanitizeLocalDeployment(raw);
    const json = JSON.stringify(sanitized);

    expect(sanitized.schema_version).toBe(1);
    expect(sanitized.network.name).toBe("local");
    expect(sanitized.network.passphrase).toBe(
      (raw.network as { passphrase: string }).passphrase,
    );
    expect(sanitized.network.rpc_url).toBe((raw.network as { rpc_url: string }).rpc_url);
    expect(sanitized.network.horizon_url).toBe(
      (raw.network as { horizon_url: string }).horizon_url,
    );
    expect(sanitized.network.friendbot_url).toBe(
      (raw.network as { friendbot_url: string }).friendbot_url,
    );
    expect(sanitized.assets.native_xlm_sac).toBe(
      (raw.assets as { native_xlm_sac: string }).native_xlm_sac,
    );
    expect(sanitized.assets.star_usd.code).toBe("starUSD");
    expect(sanitized.contracts.borrower_operations).toBe(
      (raw.contracts as { borrower_operations: string }).borrower_operations,
    );
    expect(sanitized.bootstrap.trove_id).toBe(1);
    expect(sanitized.risk_parameters.minimum_debt).toBe("1000000000");
    expect(sanitized.flags.local_network).toBe(true);
    expect(sanitized.flags.mock_oracle).toBe(true);
    expect(sanitized.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    expect(sanitized).not.toHaveProperty("accounts");
    expect(json).not.toContain("accounts");
    expect(json).not.toContain("SFAKESECRETADMINXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");
    expect(json).not.toContain("SFAKESECRETBORROWERAXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");
    expect(json).not.toContain("SFAKESIGNERVALUEXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");
    expect(json.toLowerCase()).not.toContain(".secret");
    expect(json).not.toMatch(/"secret"/i);
    expect(json).not.toMatch(/"signer"/i);
  });

  it("fails with the bootstrap command when the source is invalid", () => {
    expect(() => sanitizeLocalDeployment(null)).toThrow(BOOTSTRAP_COMMAND);
    expect(() => sanitizeLocalDeployment({ schema_version: 2 })).toThrow(
      BOOTSTRAP_COMMAND,
    );
    expect(() =>
      sanitizeLocalDeployment({
        schema_version: 1,
        network: { name: "testnet" },
      }),
    ).toThrow(BOOTSTRAP_COMMAND);
  });
});
