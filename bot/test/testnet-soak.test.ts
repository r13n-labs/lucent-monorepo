import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const run = promisify(execFile);

async function soak(
  readiness: (attempt: number) => { status: number; body: object },
  overrides: Record<string, string> = {},
  liveStatus = 200,
  activeCount = "1",
) {
  let attempts = 0;
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    switch (request.url) {
      case "/health/live":
        response.writeHead(liveStatus).end("{}");
        break;
      case "/health/ready": {
        const ready = readiness(++attempts);
        response.writeHead(ready.status).end(JSON.stringify(ready.body));
        break;
      }
      case "/v1/branches":
        response.end(
          JSON.stringify({
            branches: [{ branch: "xlm", eventLedger: "100", lastReconciledAt: "now", activeCount }],
          }),
        );
        break;
      case "/v1/branches/xlm/troves":
        response.end(JSON.stringify({ troves: [{ status: "Active" }] }));
        break;
      case "/metrics":
        response.setHeader("content-type", "text/plain");
        response.end("lucent_bot_info 1\n");
        break;
      default:
        response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  try {
    const { port } = server.address() as AddressInfo;
    return await run(process.execPath, ["--import", "tsx", resolve("scripts/testnet-soak.ts")], {
      timeout: 5_000,
      env: {
        ...process.env,
        SMOKE_BASE_URL: `http://127.0.0.1:${port}`,
        SOAK_DURATION_SECONDS: "0",
        SOAK_INTERVAL_SECONDS: "1",
        SOAK_MIN_RECONCILIATIONS: "1",
        SOAK_EXPECT_READY: "true",
        SOAK_READY_TIMEOUT_SECONDS: "0",
        ...overrides,
      },
    });
  } finally {
    await new Promise<void>((resolveClose, reject) => {
      server.close((error) => (error ? reject(error) : resolveClose()));
      server.closeAllConnections();
    });
  }
}

const notReady = { status: 503, body: { status: "not-ready", reasons: ["xlm is not ready"] } };
const ready = { status: 200, body: { status: "ready" } };

it("waits through a reconciliation readiness pause before checking the snapshot", async () => {
  const statuses = [notReady, notReady, ready];
  const result = await soak((attempt) => statuses[attempt - 1] ?? ready, {
    SOAK_READY_TIMEOUT_SECONDS: "2",
  });
  expect(result.stdout).toContain("soak passed for 1 branch(es)");
});

it("fails persistent unready responses with the last readiness reason", async () => {
  await expect(soak(() => notReady, { SOAK_READY_TIMEOUT_SECONDS: "0.1" })).rejects.toThrow(
    'readiness returned HTTP 503: {"status":"not-ready","reasons":["xlm is not ready"]}',
  );
});

it("keeps release soaks strict by default", async () => {
  await expect(soak((attempt) => (attempt === 1 ? notReady : ready))).rejects.toThrow(
    "readiness returned HTTP 503",
  );
});

it("does not retry other HTTP errors", async () => {
  await expect(
    soak(() => ({ status: 500, body: {} }), { SOAK_READY_TIMEOUT_SECONDS: "30" }),
  ).rejects.toThrow("readiness returned HTTP 500");
});

it("fails liveness even when readiness retries are enabled", async () => {
  await expect(soak(() => ready, { SOAK_READY_TIMEOUT_SECONDS: "30" }, 503)).rejects.toThrow(
    "liveness returned HTTP 503",
  );
});

it("still checks the snapshot after readiness recovers", async () => {
  await expect(
    soak(
      (attempt) => (attempt === 1 ? notReady : ready),
      { SOAK_READY_TIMEOUT_SECONDS: "2" },
      200,
      "2",
    ),
  ).rejects.toThrow("xlm persisted 1 active troves, contract reports 2");
});

it("still requires the configured number of full reconciliations", async () => {
  await expect(soak(() => ready, { SOAK_MIN_RECONCILIATIONS: "2" })).rejects.toThrow(
    "xlm observed 1 full reconciliations; required 2",
  );
});

it("does not wait for success when verifying fail-closed deployments", async () => {
  const result = await soak(() => notReady, {
    SOAK_EXPECT_READY: "false",
    SOAK_READY_TIMEOUT_SECONDS: "30",
  });
  expect(result.stdout).toContain("expected_ready=false");
  await expect(soak(() => ready, { SOAK_EXPECT_READY: "false" })).rejects.toThrow(
    "expected a fail-closed deployment",
  );
});

it.each(["-1", "NaN"])("rejects invalid readiness timeout %s", async (timeout) => {
  await expect(soak(() => ready, { SOAK_READY_TIMEOUT_SECONDS: timeout })).rejects.toThrow(
    "SOAK_READY_TIMEOUT_SECONDS must be non-negative",
  );
});
