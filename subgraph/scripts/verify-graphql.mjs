/** Read-only integration checks against the standard SubQuery query service. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const book = JSON.parse(readFileSync(process.env.LUCENT_ADDRESS_BOOK ?? resolve(root, "src/config/generated/addresses.json"), "utf8"));
const source = readFileSync(resolve(root, "src/query/ordering.ts"), "utf8");
const ordering = source.match(/export const ORDERING_QUERY = `([\s\S]*?)`;/)?.[1];
const owners = source.match(/export const OWNER_TROVES_QUERY = `([\s\S]*?)`;/)?.[1];
if (!ordering || !owners) throw new Error("Query templates missing");
const endpoint = process.env.LUCENT_GRAPHQL_URL ?? "http://localhost:3000";
const branch = book.assets.nativeXlmSac;
async function query(document, variables = {}) {
  const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: document, variables }), signal: AbortSignal.timeout(10_000) });
  const result = await response.json();
  if (!response.ok || result.errors || !result.data) throw new Error(JSON.stringify(result.errors ?? response.status));
  return result.data;
}
const nodes = []; let afterId = 0;
for (let page = 0; ; page++) {
  if (page > 100) throw new Error("Verification exceeds 10,000 nodes; use a deliberately scoped larger verification run");
  const data = await query(`query Nodes($branch: String!, $after: Float!) {
    sortedTroveNodes(first: 100, orderBy: TROVE_ID_ASC, filter: {branchId: {equalTo: $branch}, troveId: {greaterThan: $after}}) {
      nodes { troveId annualInterestRate }
    }
  }`, { branch, after: afterId });
  const pageNodes = data.sortedTroveNodes.nodes;
  nodes.push(...pageNodes);
  if (nodes.length > 10_000) throw new Error("Verification exceeds 10,000 nodes; scope the run explicitly");
  if (pageNodes.length < 100) break;
  afterId = pageNodes.at(-1).troveId;
}
const compare = (a, b) => BigInt(a.annualInterestRate) < BigInt(b.annualInterestRate) ? -1 :
  BigInt(a.annualInterestRate) > BigInt(b.annualInterestRate) ? 1 : a.troveId - b.troveId;
nodes.sort(compare);
const cases = [{ rate: 0n, id: 0xffff_ffff, exclude: [] }];
for (const node of nodes.slice(0, 8)) {
  cases.push({ rate: BigInt(node.annualInterestRate), id: 0xffff_ffff, exclude: [] });
  cases.push({ rate: BigInt(node.annualInterestRate), id: node.troveId, exclude: [node.troveId] });
}
if (nodes.length) cases.push({ rate: BigInt(nodes.at(-1).annualInterestRate) + 1n, id: 0xffff_ffff, exclude: [] });
for (const test of cases) {
  const data = await query(ordering, { stateId: "global", branch, rate: String(test.rate), insertId: test.id, exclude: test.exclude });
  if (!data.indexerState?.discoveryComplete) throw new Error("Discovery incomplete; cannot validate hints");
  const filtered = nodes.filter(n => !test.exclude.includes(n.troveId));
  const nextIndex = filtered.findIndex(n => compare(n, { annualInterestRate: test.rate, troveId: test.id }) >= 0);
  const previous = nextIndex === -1 ? filtered.at(-1)?.troveId : filtered[nextIndex - 1]?.troveId;
  const next = nextIndex === -1 ? undefined : filtered[nextIndex]?.troveId;
  if (data.previous.nodes[0]?.troveId !== previous || data.next.nodes[0]?.troveId !== next) throw new Error("Ordering query returned wrong neighbors");
}
const observed = await query(`query Owners($branch: String!) {
  troveObservations(first: 100, filter: {branchId: {equalTo: $branch}, owner: {isNull: false}}) { nodes { troveId owner } }
}`, { branch });
for (const node of observed.troveObservations.nodes.slice(0, 8)) {
  const data = await query(owners, { stateId: "global", branch, owner: node.owner, afterId: node.troveId - 1, limit: 1 });
  if (data.troveObservations.nodes[0]?.troveId !== node.troveId) throw new Error("Owner discovery query missed a known trove");
}
console.log(`PASS: ${nodes.length} sorted nodes, ${cases.length} ordering cases, owner discovery queries. No transactions submitted.`);
