import { ADDRESSES, PRIMARY_BRANCH_ID } from "../config";
import { Branch, ContractObservation } from "../types";
import { BRANCH_ROLES, ensureBranch, registerBranchContract } from "../mappings/common";
import { entryValue, instanceKey, readEntries } from "./storage";

/** Bounded by registry MAX_COLLATERALS=10. Recovers branch discovery when
 * activation events predate RPC retention, without inventing their history. */
export async function discoverRegistry(): Promise<void> {
  const contract = ADDRESSES.contracts.collateral_registry;
  const id = `${contract}:branch_discovery`;
  const row = await ContractObservation.get(id) ?? ContractObservation.create({ id, contract, method: "branch_discovery", observedAt: new Date(0) });
  try {
    const key = instanceKey(contract), result = await readEntries([key]);
    const data = entryValue(result.values, key);
    if (Number(data?.StorageVersion) !== ADDRESSES.storageVersions.collateral_registry || !Array.isArray(data.Tokens) || data.Tokens.length > 10) throw new Error("Unsupported/archived registry instance");
    const tokens: string[] = data.Tokens;
    if (tokens.length && tokens[0] !== PRIMARY_BRANCH_ID) throw new Error("Manifest primary collateral is not registry branch zero");
    for (const [index, token] of tokens.entries()) {
      const info = data[JSON.stringify(["Branch", token])];
      if (!info || BRANCH_ROLES.some(role => typeof info[role] !== "string")) throw new Error(`Unreadable registry branch ${index}`);
      const existing = await Branch.get(token);
      if (!existing) await ensureBranch(token, { index, contracts: info });
      for (const role of BRANCH_ROLES) await registerBranchContract(info[role], token, role);
    }
    row.value = JSON.stringify(tokens); row.observedLedger = result.ledger; row.observedAt = new Date(); row.error = undefined;
  } catch (error) { row.error = String(error).slice(0, 1500); logger.error(`Registry discovery deferred: ${row.error}`); }
  await row.save();
}
