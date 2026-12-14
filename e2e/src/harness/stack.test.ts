import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadStackPin } from "../stack.js";

const HERE = dirname(fileURLToPath(import.meta.url));

describe("RUN-01 stack pin", () => {
  it("pins Quickstart by digest rather than a floating testing tag", () => {
    const pin = loadStackPin();
    expect(pin.quickstart.image).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(pin.quickstart.image).not.toBe("stellar/quickstart:testing");
    expect(pin.smoke_limits).toBe("unlimited");
    expect(pin.assurance_limits).toBe("testnet");
    expect(pin.debug_limits).toBe("unlimited");
    expect(pin.stellar_cli).toBe("27.0.0");
  });

  it("default compose uses unlimited smoke limits; assurance overlay holds the pin", () => {
    const compose = readFileSync(resolve(HERE, "../../docker-compose.yml"), "utf8");
    const pin = loadStackPin();
    expect(compose).toContain("stellar/quickstart:testing");
    expect(compose).not.toContain(pin.quickstart.index_digest);
    expect(compose).toContain('"--limits", "unlimited"');
    const assurance = readFileSync(
      resolve(HERE, "../../docker-compose.assurance.yml"),
      "utf8",
    );
    expect(assurance).toContain(pin.quickstart.image);
    expect(assurance).toContain('"--limits", "testnet"');
    const debug = readFileSync(
      resolve(HERE, "../../docker-compose.debug.yml"),
      "utf8",
    );
    expect(debug).toContain("unlimited");
  });
});
