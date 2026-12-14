const baseUrl = (process.env.TTL_SOAK_BASE_URL ?? "http://127.0.0.1:3002").replace(/\/$/, "");
const durationSeconds = Number(process.env.TTL_SOAK_DURATION_SECONDS ?? "1800");
const intervalSeconds = Number(process.env.TTL_SOAK_INTERVAL_SECONDS ?? "10");
const minimumAudits = Number(process.env.TTL_SOAK_MIN_AUDITS ?? "2");
const expectReady = process.env.TTL_SOAK_EXPECT_READY !== "false";

if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
  throw new Error("TTL_SOAK_DURATION_SECONDS must be non-negative");
}
if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
  throw new Error("TTL_SOAK_INTERVAL_SECONDS must be positive");
}
if (!Number.isInteger(minimumAudits) || minimumAudits < 1) {
  throw new Error("TTL_SOAK_MIN_AUDITS must be a positive integer");
}

const auditTimestamps = new Set();
let previousLedger: bigint | null = null;
let samples = 0;
const deadline = Date.now() + durationSeconds * 1_000;

async function request(path: string) {
  const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(15_000) });
  const body = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  return {
    response,
    body,
    json: body && contentType.includes("application/json") ? JSON.parse(body) : null,
  };
}

function nonNegativeInteger(value: unknown, field: string): bigint {
  const text = String(value ?? "");
  if (!/^\d+$/.test(text)) throw new Error(`${field} is not a non-negative integer`);
  return BigInt(text);
}

async function sample() {
  const live = await request("/health/live");
  if (!live.response.ok) throw new Error(`TTL liveness returned HTTP ${live.response.status}`);

  const ready = await request("/health/ready");
  if (expectReady && !ready.response.ok) {
    throw new Error(`TTL readiness returned HTTP ${ready.response.status}: ${ready.body}`);
  }
  if (!expectReady && ready.response.ok) {
    throw new Error("expected fail-closed TTL readiness, but the service returned success");
  }
  if (!expectReady && (!Array.isArray(ready.json?.reasons) || ready.json.reasons.length === 0)) {
    throw new Error("fail-closed TTL readiness returned no reason list");
  }

  const status = await request("/v1/ttl/status");
  if (!status.response.ok || !status.json) throw new Error("TTL status response is invalid");
  if (status.json.executionEnabled !== false || status.json.submitEnabled !== false) {
    throw new Error("TTL testnet soak must keep execution and submission disabled");
  }
  if (status.json.running !== true || status.json.lastError !== null) {
    throw new Error("TTL auditor is not running cleanly");
  }
  if (!status.json.lastSuccessAt) throw new Error("TTL auditor has no successful audit");
  if (status.json.staticInventoryComplete !== true) {
    throw new Error("TTL static inventory is incomplete");
  }
  if (!Number.isInteger(status.json.targetCount) || status.json.targetCount < 1) {
    throw new Error("TTL status contains no targets");
  }
  if (expectReady && status.json.productionReady !== true) {
    throw new Error("TTL status is not production-ready");
  }
  if (!expectReady && status.json.productionReady !== false) {
    throw new Error("expected TTL status to remain fail-closed");
  }
  const latestLedger = nonNegativeInteger(status.json.latestLedger, "TTL latest ledger");
  if (previousLedger !== null && latestLedger < previousLedger) {
    throw new Error("TTL audit ledger regressed");
  }
  previousLedger = latestLedger;
  auditTimestamps.add(status.json.lastSuccessAt);

  const allTargets = [];
  let cursor = "0";
  let reportedTargetCount = null;
  do {
    const targets = await request(`/v1/ttl/targets?limit=200&cursor=${cursor}`);
    if (!targets.response.ok || !Array.isArray(targets.json?.targets)) {
      throw new Error("TTL target response is invalid");
    }
    if (reportedTargetCount === null) reportedTargetCount = targets.json.totalCount;
    if (targets.json.totalCount !== reportedTargetCount) {
      throw new Error("TTL target count changed during pagination");
    }
    allTargets.push(...targets.json.targets);
    if (
      targets.json.nextCursor !== null &&
      (typeof targets.json.nextCursor !== "string" || !/^\d+$/.test(targets.json.nextCursor))
    ) {
      throw new Error("TTL target response contains an invalid continuation cursor");
    }
    cursor = targets.json.nextCursor;
  } while (cursor !== null);
  if (
    reportedTargetCount !== status.json.targetCount ||
    allTargets.length !== reportedTargetCount
  ) {
    throw new Error("TTL target enumeration does not match status");
  }
  if (new Set(allTargets.map((target) => target.id)).size !== allTargets.length) {
    throw new Error("TTL target enumeration contains duplicate semantic IDs");
  }
  for (const target of allTargets) {
    if (
      nonNegativeInteger(target.latestLedger, `TTL target ${target.id} ledger`) !== latestLedger
    ) {
      throw new Error(`TTL target ${target.id} belongs to another audit ledger`);
    }
  }

  const plan = await request("/v1/ttl/plan");
  if (
    !plan.response.ok ||
    plan.json?.mode !== "read-only" ||
    !Array.isArray(plan.json?.batches) ||
    !Number.isInteger(plan.json?.candidateCount) ||
    plan.json.candidateCount < 0
  ) {
    throw new Error("TTL renewal plan response is invalid");
  }

  const metrics = await request("/metrics");
  if (
    !metrics.response.ok ||
    !metrics.body.includes("lucent_ttl_audits_total") ||
    !metrics.body.includes("lucent_ttl_static_inventory_complete")
  ) {
    throw new Error("TTL metrics endpoint is unavailable or incomplete");
  }
  samples += 1;
}

do {
  await sample();
  if (Date.now() >= deadline) break;
  await new Promise((resolve) => setTimeout(resolve, intervalSeconds * 1_000));
} while (Date.now() <= deadline);

if (auditTimestamps.size < minimumAudits) {
  throw new Error(
    `observed ${auditTimestamps.size} distinct TTL audits; required ${minimumAudits}`,
  );
}
process.stdout.write(
  `TTL soak passed: samples=${samples}, audits=${auditTimestamps.size}, latest_ledger=${previousLedger}, expected_ready=${expectReady}\n`,
);
