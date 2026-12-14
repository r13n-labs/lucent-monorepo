#!/usr/bin/env node

// Read-only measurement of the XLM/USD observations published by Reflector's
// mainnet external-markets SEP-40 contract. Uses only Node's built-in fetch.

const RPC_URL = 'https://mainnet.sorobanrpc.com';
const REFLECTOR = 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN';
const LEDGER_CHUNK = 9_000; // Public Stellar RPC limits a getEvents scan to 10k ledgers.
const PAGE_LIMIT = 1_000;

let requestId = 0;

async function rpc(method, params = {}) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const response = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (body.error) throw new Error(JSON.stringify(body.error));
      return body.result;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

function extractUpdate(event) {
  const [namespace, operation, timestamp] = event.topicJson ?? [];
  if (namespace?.symbol !== 'REFLECTOR' || operation?.symbol !== 'update') return null;
  const updateData = event.valueJson?.map?.find((entry) => entry.key?.symbol === 'update_data');
  const xlm = updateData?.val?.vec?.find((pair) => pair.vec?.[0]?.symbol === 'XLM');

  const sourceTime = Number(timestamp?.u64) / 1_000;
  const publishedTime = Date.parse(event.ledgerClosedAt) / 1_000;
  if (!Number.isSafeInteger(sourceTime) || !Number.isSafeInteger(publishedTime)) {
    throw new Error(`Invalid timestamp in event ${event.id}`);
  }
  return {
    id: event.id,
    ledger: event.ledger,
    txHash: event.txHash,
    hasXlm: Boolean(xlm),
    sourceTime,
    publishedTime,
  };
}

async function updatesInWindow(startLedger, endLedger) {
  const found = [];
  let cursor;
  for (;;) {
    const params = {
      filters: [{ type: 'contract', contractIds: [REFLECTOR] }],
      pagination: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      xdrFormat: 'json',
    };
    if (!cursor) Object.assign(params, { startLedger, endLedger });
    const page = await rpc('getEvents', params);
    for (const event of page.events ?? []) {
      const update = extractUpdate(event);
      if (update) found.push(update);
    }
    if (!page.events?.length || page.events.length < PAGE_LIMIT) break;
    if (!page.cursor || page.cursor === cursor) throw new Error('Missing or repeated page cursor');
    cursor = page.cursor;
  }
  return found;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.ceil(p * sorted.length) - 1];
}

function summarize(updates, health, window) {
  const all = [...new Map(updates.map((update) => [update.id, update])).values()];
  const sorted = all.filter((update) => update.hasXlm)
    .sort((left, right) => left.publishedTime - right.publishedTime || left.id.localeCompare(right.id));
  const gaps = [];
  const publicationLags = [];
  const sourceSteps = [];
  let nonIncreasingSourceTimes = 0;
  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index];
    publicationLags.push(current.publishedTime - current.sourceTime);
    if (index === 0) continue;
    const previous = sorted[index - 1];
    const sourceStep = current.sourceTime - previous.sourceTime;
    if (sourceStep <= 0) nonIncreasingSourceTimes += 1;
    sourceSteps.push(sourceStep);
    gaps.push({
      previousSource: new Date(previous.sourceTime * 1_000).toISOString(),
      nextPublication: new Date(current.publishedTime * 1_000).toISOString(),
      previousLedger: previous.ledger,
      nextLedger: current.ledger,
      nextTxHash: current.txHash,
      sourceStepSeconds: sourceStep,
      publicationGapSeconds: current.publishedTime - previous.publishedTime,
      maximumPriceAgeSeconds: current.publishedTime - previous.sourceTime,
      secondsBeyond600: Math.max(0, current.publishedTime - previous.sourceTime - 600),
    });
  }

  const metric = (values) => {
    const ordered = [...values].sort((left, right) => left - right);
    return {
      min: ordered[0] ?? null,
      median: percentile(ordered, 0.5),
      p95: percentile(ordered, 0.95),
      p99: percentile(ordered, 0.99),
      max: ordered.at(-1) ?? null,
    };
  };
  const latestLedgerTime = Number(health.latestLedgerCloseTime);
  const last = sorted.at(-1);
  const sourceStepCounts = Object.fromEntries(
    [...new Set(sourceSteps)].sort((left, right) => left - right)
      .map((step) => [String(step), sourceSteps.filter((value) => value === step).length]),
  );
  const daily = {};
  for (const gap of gaps) {
    const day = gap.previousSource.slice(0, 10);
    daily[day] ??= { intervals: 0, over600: 0, over660: 0, over900: 0 };
    daily[day].intervals += 1;
    if (gap.maximumPriceAgeSeconds > 600) daily[day].over600 += 1;
    if (gap.maximumPriceAgeSeconds > 660) daily[day].over660 += 1;
    if (gap.maximumPriceAgeSeconds > 900) daily[day].over900 += 1;
  }
  return {
    source: { rpc: RPC_URL, reflectorContract: REFLECTOR, network: 'Stellar public' },
    sampledLedgerRange: window,
    sampledLedgerTimes: {
      oldest: new Date(Number(health.oldestLedgerCloseTime) * 1_000).toISOString(),
      latest: new Date(latestLedgerTime * 1_000).toISOString(),
    },
    reflectorUpdateEventCount: all.length,
    xlmUpdateCount: sorted.length,
    reflectorUpdatesWithoutXlm: all.length - sorted.length,
    completeIntervals: gaps.length,
    firstXlmPublication: sorted[0] ? new Date(sorted[0].publishedTime * 1_000).toISOString() : null,
    lastXlmPublication: last ? new Date(last.publishedTime * 1_000).toISOString() : null,
    ageAtSampleTipSeconds: last ? latestLedgerTime - last.sourceTime : null,
    publicationLagSeconds: metric(publicationLags),
    publicationGapSeconds: metric(gaps.map((gap) => gap.publicationGapSeconds)),
    sourceTimestampStepSeconds: metric(sourceSteps),
    sourceTimestampStepCounts: sourceStepCounts,
    peakPriceAgeBeforeNextUpdateSeconds: metric(gaps.map((gap) => gap.maximumPriceAgeSeconds)),
    intervalsExceeding300Seconds: gaps.filter((gap) => gap.maximumPriceAgeSeconds > 300).length,
    intervalsExceeding600Seconds: gaps.filter((gap) => gap.maximumPriceAgeSeconds > 600).length,
    intervalsExceeding660Seconds: gaps.filter((gap) => gap.maximumPriceAgeSeconds > 660).length,
    intervalsExceeding900Seconds: gaps.filter((gap) => gap.maximumPriceAgeSeconds > 900).length,
    totalSecondsBeyond300: gaps.reduce(
      (sum, gap) => sum + Math.max(0, gap.maximumPriceAgeSeconds - 300), 0,
    ),
    totalSecondsBeyond600: gaps.reduce((sum, gap) => sum + gap.secondsBeyond600, 0),
    totalSecondsBeyond660: gaps.reduce(
      (sum, gap) => sum + Math.max(0, gap.maximumPriceAgeSeconds - 660), 0,
    ),
    nonIncreasingSourceTimes,
    daily,
    longestGaps: gaps.sort((left, right) => right.maximumPriceAgeSeconds - left.maximumPriceAgeSeconds).slice(0, 10),
  };
}

const health = await rpc('getHealth');
// Retention advances while the scan runs; leave a small margin at its edge.
const start = health.oldestLedger + 100;
const end = health.latestLedger + 1;
const updates = [];
for (let first = start; first < end; first += LEDGER_CHUNK) {
  const last = Math.min(first + LEDGER_CHUNK, end);
  updates.push(...await updatesInWindow(first, last));
}
console.log(JSON.stringify(summarize(updates, health, { startLedger: start, endLedgerExclusive: end }), null, 2));
