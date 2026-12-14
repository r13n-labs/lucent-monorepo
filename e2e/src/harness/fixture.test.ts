import { describe, expect, it } from "vitest";
import { reuseLocalEnabled } from "./fixture.js";

describe("fresh fixture policy", () => {
  it("treats reuse as opt-in via E2E_REUSE_LOCAL or E2E_RESUME", () => {
    const previousReuse = process.env.E2E_REUSE_LOCAL;
    const previousResume = process.env.E2E_RESUME;
    delete process.env.E2E_REUSE_LOCAL;
    delete process.env.E2E_RESUME;
    expect(reuseLocalEnabled()).toBe(false);
    process.env.E2E_REUSE_LOCAL = "1";
    expect(reuseLocalEnabled()).toBe(true);
    delete process.env.E2E_REUSE_LOCAL;
    process.env.E2E_RESUME = "1";
    expect(reuseLocalEnabled()).toBe(true);
    if (previousReuse === undefined) {
      delete process.env.E2E_REUSE_LOCAL;
    } else {
      process.env.E2E_REUSE_LOCAL = previousReuse;
    }
    if (previousResume === undefined) {
      delete process.env.E2E_RESUME;
    } else {
      process.env.E2E_RESUME = previousResume;
    }
  });
});
