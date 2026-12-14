const baseUrl = (process.env.SMOKE_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const durationSeconds = Number(process.env.SOAK_DURATION_SECONDS ?? "1800");
const intervalSeconds = Number(process.env.SOAK_INTERVAL_SECONDS ?? "10");
const minimumReconciliations = Number(process.env.SOAK_MIN_RECONCILIATIONS ?? "2");
const expectReady = process.env.SOAK_EXPECT_READY !== "false";
const readyTimeoutSeconds = Number(process.env.SOAK_READY_TIMEOUT_SECONDS ?? "0");

if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
  throw new Error("SOAK_DURATION_SECONDS must be non-negative");
}
if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
  throw new Error("SOAK_INTERVAL_SECONDS must be positive");
}
if (!Number.isInteger(minimumReconciliations) || minimumReconciliations < 1) {
  throw new Error("SOAK_MIN_RECONCILIATIONS must be a positive integer");
}
if (!Number.isFinite(readyTimeoutSeconds) || readyTimeoutSeconds < 0) {
  throw new Error("SOAK_READY_TIMEOUT_SECONDS must be non-negative");
}

const checkpoint = new Map();
const reconciliations = new Map();
const sampledBranches = new Set();
const deadline = Date.now() + durationSeconds * 1_000;

async function request(path: string) {
  const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(10_000) });
  const body = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  return {
    response,
    body,
    json: body && contentType.includes("application/json") ? JSON.parse(body) : null,
  };
}

async function checkReadiness() {
  const readyDeadline = Date.now() + readyTimeoutSeconds * 1_000;
  for (;;) {
    const live = await request("/health/live");
    if (!live.response.ok) throw new Error(`liveness returned HTTP ${live.response.status}`);
    const ready = await request("/health/ready");
    if (!expectReady || ready.response.ok) return ready;
    // Full reconciliation deliberately withdraws readiness until replay commits.
    // Local assurance can wait for that bounded pause; release soaks stay strict.
    const remaining = readyDeadline - Date.now();
    if (ready.response.status !== 503 || remaining <= 0) {
      throw new Error(`readiness returned HTTP ${ready.response.status}: ${ready.body}`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
}

async function sample() {
  const ready = await checkReadiness();
  if (!expectReady && ready.response.ok) {
    throw new Error("expected a fail-closed deployment, but readiness returned success");
  }
  if (!expectReady && !Array.isArray(ready.json?.reasons)) {
    throw new Error("fail-closed readiness returned no reasons");
  }

  const branchResponse = await request("/v1/branches");
  if (!branchResponse.response.ok || !Array.isArray(branchResponse.json?.branches)) {
    throw new Error("branch status response is invalid");
  }
  if (branchResponse.json.branches.length === 0) {
    throw new Error("branch status response contains no configured branches");
  }
  for (const branch of branchResponse.json.branches) {
    const id = branch.branch;
    sampledBranches.add(id);
    if (expectReady && (!branch.eventLedger || !branch.lastReconciledAt)) {
      throw new Error(`${id} has no durable checkpoint or reconciliation timestamp`);
    }
    if (branch.eventLedger) {
      const ledger = BigInt(branch.eventLedger);
      const prior = checkpoint.get(id);
      if (prior !== undefined && ledger < prior) throw new Error(`${id} event ledger regressed`);
      checkpoint.set(id, ledger);
    }
    if (branch.lastReconciledAt) {
      const values = reconciliations.get(id) ?? new Set();
      values.add(branch.lastReconciledAt);
      reconciliations.set(id, values);
    }
    if (expectReady) {
      const troves = await request(`/v1/branches/${encodeURIComponent(id)}/troves`);
      if (!troves.response.ok || !Array.isArray(troves.json?.troves)) {
        throw new Error(`${id} trove enumeration response is invalid`);
      }
      const active = troves.json.troves.filter(
        (trove: { status?: string }) => trove.status === "Active",
      ).length;
      if (BigInt(active) !== BigInt(branch.activeCount)) {
        throw new Error(
          `${id} persisted ${active} active troves, contract reports ${branch.activeCount}`,
        );
      }
    }
  }
  const metrics = await request("/metrics");
  if (!metrics.response.ok || !metrics.body.includes("lucent_bot_info")) {
    throw new Error("metrics endpoint is unavailable or incomplete");
  }
}

do {
  await sample();
  if (Date.now() >= deadline) break;
  await new Promise((resolve) => setTimeout(resolve, intervalSeconds * 1_000));
} while (Date.now() <= deadline);

if (expectReady) {
  if (reconciliations.size === 0) {
    throw new Error("no branch reconciliation timestamps were observed");
  }
  for (const [branch, values] of reconciliations) {
    if (values.size < minimumReconciliations) {
      throw new Error(
        `${branch} observed ${values.size} full reconciliations; required ${minimumReconciliations}`,
      );
    }
  }
}
process.stdout.write(
  `soak passed for ${sampledBranches.size} branch(es), duration=${durationSeconds}s, expected_ready=${expectReady}\n`,
);
